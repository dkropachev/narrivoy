package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

type artifact struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
}

type downloadApproval struct {
	ClipID string `json:"clipId"`
	Reason string `json:"reason"`
}

type stage struct {
	Status           string            `json:"status"`
	InputHash        string            `json:"inputSha256"`
	Output           *artifact         `json:"output,omitempty"`
	Artifacts        []artifact        `json:"artifacts,omitempty"`
	ProviderIDs      []string          `json:"providerIds,omitempty"`
	Findings         []string          `json:"findings,omitempty"`
	RuleContext      *[]string         `json:"ruleContext,omitempty"`
	Approval         *downloadApproval `json:"downloadApproval,omitempty"`
	PendingDownloads []string          `json:"pendingSunoDownloadIds,omitempty"`
	SunoReviewPolicy string            `json:"sunoReviewPolicy,omitempty"`
	Error            string            `json:"error,omitempty"`
	Updated          time.Time         `json:"updatedAt"`
}

type bookRule struct {
	Rule       string `json:"rule"`
	Checkpoint string `json:"checkpoint"`
}

type manifest struct {
	CodexTransport string           `json:"codexTransport,omitempty"`
	BundleRevision string           `json:"bundleRevision,omitempty"`
	RunID          string           `json:"runId"`
	Version        int              `json:"version"`
	Config         configuration    `json:"config"`
	SourceName     string           `json:"sourceName"`
	Source         artifact         `json:"manuscript"`
	Refs           []artifact       `json:"references,omitempty"`
	BookRules      []bookRule       `json:"bookRules,omitempty"`
	Stages         map[string]stage `json:"stages"`
}

type runState struct {
	root string
	mu   sync.Mutex
	data manifest
}

type stepResult[T any] struct {
	Value            T
	Paths            []string
	ProviderIDs      []string
	Findings         []string
	BookRules        []string
	RuleContext      *[]string
	Approval         *downloadApproval
	PendingDownloads []string
	SunoReviewPolicy string
}

func fileHash(path string) (string, error) {
	data, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer data.Close()
	h := sha256.New()
	if _, err := io.Copy(h, data); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func digest(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

func atomicFile(path string, write func(io.Writer) error) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	out, err := os.CreateTemp(dir, ".writing-")
	if err != nil {
		return err
	}
	defer os.Remove(out.Name())
	err = errors.Join(write(out), out.Sync(), out.Close())
	if err != nil {
		return err
	}
	if err := os.Rename(out.Name(), path); err != nil {
		return err
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

func writeJSON(path string, value any) error {
	return atomicFile(path, func(out io.Writer) error {
		enc := json.NewEncoder(out)
		enc.SetIndent("", "  ")
		enc.SetEscapeHTML(false)
		return enc.Encode(value)
	})
}

func readJSON(path string, value any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, value)
}

func (s *runState) artifact(path string) (artifact, error) {
	value, err := fileHash(filepath.Join(s.root, path))
	return artifact{path, value}, err
}

func (s *runState) valid(file artifact) bool {
	actual, err := s.artifact(file.Path)
	return err == nil && actual.SHA256 == file.SHA256
}

func (s *runState) bookRules() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	rules := make([]string, 0, len(s.data.BookRules))
	for _, entry := range s.data.BookRules {
		rules = append(rules, entry.Rule)
	}
	return rules
}

func (s *runState) rulesForDraft(name string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	draft := s.data.Stages[name]
	if draft.RuleContext != nil {
		return append([]string{}, (*draft.RuleContext)...)
	}
	// Older drafts preceded the snapshot field. Use the retained provenance
	// to recover rules already recorded when the draft completed.
	rules := make([]string, 0, len(s.data.BookRules))
	for _, entry := range s.data.BookRules {
		origin := s.data.Stages[entry.Checkpoint]
		if origin.Status == "complete" && !origin.Updated.After(draft.Updated) {
			rules = append(rules, entry.Rule)
		}
	}
	return rules
}

var sentenceBreak = regexp.MustCompile(`[.!?]+["'”’)\]]* |[。！？]`)

func acceptBookRules(rules []bookRule, checkpoint string, proposed []string) []bookRule {
	accepted := 0
	for _, text := range proposed {
		rule := strings.Join(strings.Fields(text), " ")
		sentence := strings.TrimRight(rule, ".!。！\"'”’")
		if utf8.RuneCountInString(rule) > 160 || !strings.ContainsFunc(sentence, unicode.IsLetter) ||
			strings.HasSuffix(sentence, "?") || sentenceBreak.MatchString(sentence) {
			continue
		}
		duplicate := false
		for _, existing := range rules {
			if strings.EqualFold(existing.Rule, rule) {
				duplicate = true
				break
			}
		}
		if duplicate {
			continue
		}
		rules = append(rules, bookRule{Rule: rule, Checkpoint: checkpoint})
		accepted++
		if accepted == 3 {
			break
		}
	}
	return rules
}

func (s *runState) update(name string, record stage, proposedRules ...string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	record.Updated = time.Now().UTC()
	previous, exists := s.data.Stages[name]
	previousRules := s.data.BookRules
	s.data.Stages[name] = record
	if record.Status == "complete" && len(proposedRules) > 0 {
		s.data.BookRules = acceptBookRules(previousRules, name, proposedRules)
	}
	if err := writeJSON(filepath.Join(s.root, "manifest.json"), s.data); err != nil {
		s.data.BookRules = previousRules
		if exists {
			s.data.Stages[name] = previous
		} else {
			delete(s.data.Stages, name)
		}
		return err
	}
	return nil
}

func checkpoint[T any](ctx context.Context, s *runState, name string, input any, work func() (stepResult[T], error)) (T, error) {
	var value T
	if err := ctx.Err(); err != nil {
		return value, err
	}
	data, err := json.Marshal(input)
	if err != nil {
		return value, err
	}
	binding := digest(data)
	s.mu.Lock()
	old := s.data.Stages[name]
	s.mu.Unlock()
	if old.Status == "complete" && old.InputHash == binding && old.Output != nil && s.valid(*old.Output) {
		valid := true
		for _, file := range old.Artifacts {
			valid = valid && s.valid(file)
		}
		if valid {
			err := readJSON(filepath.Join(s.root, old.Output.Path), &value)
			return value, err
		}
	}
	record := stage{Status: "running", InputHash: binding}
	if old.InputHash == binding {
		record.ProviderIDs, record.Approval, record.PendingDownloads = old.ProviderIDs, old.Approval, old.PendingDownloads
		record.SunoReviewPolicy = old.SunoReviewPolicy
	}
	if err := s.update(name, record); err != nil {
		return value, err
	}
	result, err := work()
	record.Findings = result.Findings
	record.RuleContext = result.RuleContext
	if result.ProviderIDs != nil {
		record.ProviderIDs = result.ProviderIDs
	}
	record.Approval, record.PendingDownloads = result.Approval, result.PendingDownloads
	record.SunoReviewPolicy = result.SunoReviewPolicy
	if err == nil {
		for _, path := range result.Paths {
			file, hashErr := s.artifact(path)
			if hashErr != nil {
				err = hashErr
				break
			}
			record.Artifacts = append(record.Artifacts, file)
		}
	}
	if err == nil {
		path := filepath.Join("checkpoints", filepath.FromSlash(name), "output.json")
		err = writeJSON(filepath.Join(s.root, path), result.Value)
		if err == nil {
			file, hashErr := s.artifact(path)
			err = hashErr
			record.Output = &file
		}
	}
	record.Status = "complete"
	if err != nil {
		record.Status, record.Error = "blocked", err.Error()
		if ctx.Err() != nil && record.Approval == nil {
			record.Status = "interrupted"
		}
	}
	return result.Value, errors.Join(err, s.update(name, record, result.BookRules...))
}

func lockRun(dir string) (func(), error) {
	lock, err := os.OpenFile(filepath.Join(dir, "run.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, fmt.Errorf("could not lock run %s: %w", dir, err)
	}
	return func() { lock.Close() }, nil
}

func running(dir string) (bool, error) {
	lock, err := os.Open(filepath.Join(dir, "run.lock"))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer lock.Close()
	err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if errors.Is(err, syscall.EWOULDBLOCK) {
		return true, nil
	}
	return false, err
}

type commandError struct {
	name string
	exit *exec.ExitError
}

func (e *commandError) Error() string {
	return fmt.Sprintf("%s: %s", e.name, strings.TrimSpace(string(e.exit.Stderr)))
}

func (e *commandError) Unwrap() error { return e.exit }

func command(ctx context.Context, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGTERM, Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM) }
	cmd.WaitDelay = 5 * time.Second
	data, err := cmd.Output()
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && len(exit.Stderr) > 0 {
			return data, &commandError{name, exit}
		}
		return data, fmt.Errorf("%s: %w", name, err)
	}
	return data, nil
}

func parseRelativeURL(href string) (string, error) {
	u, err := url.Parse(href)
	if err != nil || u.Path == "" || strings.HasPrefix(u.Path, "/") || u.Host != "" || u.IsAbs() {
		return "", fmt.Errorf("invalid EPUB spine reference %q", href)
	}
	return u.Path, nil
}
