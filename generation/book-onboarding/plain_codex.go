package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	sdk "github.com/dkropachev/universal-ai-sdk"
)

// plainCodex uses the signed-in Codex already on PATH. The SDK still validates
// every structured agent result and owns the logical session lifecycle.
type plainCodex struct {
	project string
	model   string
	agents  sync.Map
}

func (*plainCodex) ValidateContent(request sdk.Request) error {
	for _, block := range request.Content {
		if block.Type != sdk.ContentText && block.Type != sdk.ContentImage {
			return sdk.ErrUnsupportedContent
		}
	}
	return nil
}

func (c *plainCodex) Start(ctx context.Context, request sdk.Request) error {
	session, err := startPlainCodex(ctx, c.project, request.Agent.Model, request.Agent.Instructions, false)
	if err == nil {
		c.agents.Store(request.AgentID, session)
	}
	return err
}

func (c *plainCodex) CloseAgent(_ context.Context, id string) error {
	if session, exists := c.agents.LoadAndDelete(id); exists {
		session.(*plainSession).close()
	}
	return nil
}

func (c *plainCodex) Run(ctx context.Context, request sdk.Request, _ func(sdk.Event)) (sdk.Response, error) {
	session, exists := c.agents.Load(request.AgentID)
	if !exists {
		return sdk.Response{}, fmt.Errorf("plain Codex session is unavailable")
	}
	input := plainInput(request.Content)
	if len(input) == 0 {
		input = []schema{{"type": "text", "text": request.Prompt}}
	}
	result, err := session.(*plainSession).turn(ctx, input, request.Agent.OutputSchema, nil)
	return sdk.Response{Structured: json.RawMessage(result)}, err
}

func plainInput(blocks []sdk.ContentBlock) []schema {
	input := make([]schema, 0, len(blocks))
	for _, block := range blocks {
		switch block.Type {
		case sdk.ContentText:
			input = append(input, schema{"type": "text", "text": block.Text})
		case sdk.ContentImage:
			input = append(input, schema{"type": "image", "url": "data:" + block.Image.MediaType + ";base64," + base64.StdEncoding.EncodeToString(block.Image.Data)})
		}
	}
	return input
}

type plainFrame struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
	Params json.RawMessage `json:"params"`
	Error  *plainError     `json:"error"`
}

type plainError struct {
	Message string `json:"message"`
}

type plainSession struct {
	thread    string
	nextID    int
	command   *exec.Cmd
	input     io.WriteCloser
	frames    chan plainFrame
	done      chan struct{}
	exited    chan struct{}
	closeOnce sync.Once
}

func startPlainCodex(ctx context.Context, project, model, guidance string, images bool) (*plainSession, error) {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 45*time.Second)
		defer cancel()
	}
	cmd := exec.Command("codex", "app-server", "--listen", "stdio://",
		"-c", "mcp_servers={}", "-c", "web_search=\"disabled\"")
	cmd.Dir = project
	cmd.Env = append(os.Environ(), "OPENAI_API_KEY=", "OPENAI_BASE_URL=", "CODEX_API_KEY=", "CODEX_ACCESS_TOKEN=")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGTERM}
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		in.Close()
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		in.Close()
		out.Close()
		return nil, fmt.Errorf("start plain Codex: %w", err)
	}
	s := &plainSession{command: cmd, input: in, frames: make(chan plainFrame, 32), done: make(chan struct{}), exited: make(chan struct{})}
	stop := context.AfterFunc(ctx, s.close)
	defer stop()
	go func() {
		defer close(s.exited)
		defer cmd.Wait()
		defer close(s.frames)
		decoder := json.NewDecoder(out)
		for {
			var frame plainFrame
			if err := decoder.Decode(&frame); err != nil {
				return
			}
			select {
			case s.frames <- frame:
			case <-s.done:
				return
			}
		}
	}()
	if err := s.call(ctx, "initialize", schema{
		"clientInfo":   schema{"name": "narrivoy-book-onboard", "version": "1"},
		"capabilities": schema{"experimentalApi": true},
	}, nil, nil); err != nil {
		s.close()
		return nil, err
	}
	if err := s.send(schema{"method": "initialized"}); err != nil {
		s.close()
		return nil, err
	}
	params := schema{"ephemeral": true, "cwd": project, "approvalPolicy": "never", "sandbox": "read-only",
		"modelProvider": "openai", "developerInstructions": guidance,
		"config": schema{
			"features.shell_tool": false, "features.unified_exec": false, "features.js_repl": false,
			"features.code_mode": false, "features.multi_agent": false, "features.multi_agent_v2": false,
			"features.image_generation": images, "web_search": "disabled",
		}}
	if model != "" {
		params["model"] = model
	}
	var started struct {
		Thread struct {
			ID string `json:"id"`
		} `json:"thread"`
	}
	if err := s.call(ctx, "thread/start", params, &started, nil); err != nil {
		s.close()
		return nil, err
	}
	if started.Thread.ID == "" {
		s.close()
		return nil, fmt.Errorf("plain Codex did not start an independent thread")
	}
	s.thread = started.Thread.ID
	return s, nil
}

func (s *plainSession) close() {
	s.closeOnce.Do(func() {
		close(s.done)
		s.input.Close()
		_ = syscall.Kill(-s.command.Process.Pid, syscall.SIGTERM)
		timer := time.NewTimer(4 * time.Second)
		defer timer.Stop()
		select {
		case <-s.exited:
		case <-timer.C:
			_ = syscall.Kill(-s.command.Process.Pid, syscall.SIGKILL)
			<-s.exited
		}
	})
}

func (s *plainSession) send(message schema) error {
	if err := json.NewEncoder(s.input).Encode(message); err != nil {
		return fmt.Errorf("write plain Codex app-server request: %w", err)
	}
	return nil
}

func (s *plainSession) read(ctx context.Context) (plainFrame, error) {
	select {
	case <-ctx.Done():
		return plainFrame{}, ctx.Err()
	case frame, ok := <-s.frames:
		if !ok {
			return frame, fmt.Errorf("plain Codex app-server disconnected")
		}
		if len(frame.ID) != 0 && frame.Method != "" {
			err := s.send(schema{"id": frame.ID, "error": schema{"code": -32601, "message": "This book production session does not grant interactive requests."}})
			return plainFrame{}, err
		}
		return frame, nil
	}
}

func (s *plainSession) call(ctx context.Context, method string, params schema, output any, notification func(plainFrame)) error {
	s.nextID++
	id := s.nextID
	if err := s.send(schema{"id": id, "method": method, "params": params}); err != nil {
		return err
	}
	for {
		frame, err := s.read(ctx)
		if err != nil {
			return err
		}
		if string(frame.ID) != fmt.Sprint(id) {
			if notification != nil {
				notification(frame)
			}
			continue
		}
		if frame.Error != nil {
			return fmt.Errorf("plain Codex %s: %s", method, frame.Error.Message)
		}
		if output != nil {
			return json.Unmarshal(frame.Result, output)
		}
		return nil
	}
}

type plainItem struct {
	ID        string `json:"id"`
	Type      string `json:"type"`
	Text      string `json:"text"`
	Phase     string `json:"phase"`
	SavedPath string `json:"savedPath"`
	Status    string `json:"status"`
}

type plainTurn struct {
	ID     string      `json:"id"`
	Status string      `json:"status"`
	Error  *plainError `json:"error"`
}

func (s *plainSession) turn(ctx context.Context, input []schema, outputSchema schema, collect func(plainItem)) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Minute)
	defer cancel()
	stop := context.AfterFunc(ctx, s.close)
	defer stop()
	params := schema{"threadId": s.thread, "input": input}
	if outputSchema != nil {
		params["outputSchema"] = outputSchema
	}
	var started struct {
		Turn plainTurn `json:"turn"`
	}
	var ended *plainTurn
	var message string
	handle := func(frame plainFrame) {
		if frame.Method != "item/completed" && frame.Method != "turn/completed" {
			return
		}
		var event struct {
			Thread string    `json:"threadId"`
			TurnID string    `json:"turnId"`
			Turn   plainTurn `json:"turn"`
			Item   plainItem `json:"item"`
		}
		if json.Unmarshal(frame.Params, &event) != nil || event.Thread != s.thread {
			return
		}
		if started.Turn.ID != "" && event.TurnID != "" && event.TurnID != started.Turn.ID {
			return
		}
		if frame.Method == "turn/completed" {
			ended = &event.Turn
			return
		}
		if event.Item.Type == "agentMessage" && event.Item.Phase != "commentary" {
			message = event.Item.Text
		}
		if collect != nil {
			collect(event.Item)
		}
	}
	if err := s.call(ctx, "turn/start", params, &started, handle); err != nil {
		return "", err
	}
	for ended == nil {
		frame, err := s.read(ctx)
		if err != nil {
			return "", err
		}
		handle(frame)
	}
	if ended.Status != "completed" {
		if ended.Error != nil {
			return "", errors.New(ended.Error.Message)
		}
		return "", fmt.Errorf("plain Codex turn %s", ended.Status)
	}
	if message == "" && outputSchema != nil {
		return "", fmt.Errorf("plain Codex did not return structured output")
	}
	return message, nil
}
