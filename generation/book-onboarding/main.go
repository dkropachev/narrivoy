package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"

	sdk "github.com/dkropachev/universal-ai-sdk"
)

const usage = `Usage:
  npm run book:onboard -- run MANUSCRIPT --config CONFIG [--plain-codex]
  npm run book:onboard -- prepare MANUSCRIPT --config CONFIG [--plain-codex]
  npm run book:onboard -- status RUN_DIR
  npm run book:onboard -- resume RUN_DIR [--plain-codex] [--approve-download CLIP_ID ...]
  npm run book:onboard -- animate RUN_DIR --base INDEX_SHA256 [--picture BUNDLE_PATH] [--plain-codex]`

const runtimeDirectory = ".runtime/book-onboarding"

//go:embed suno-review-policy.txt
var sunoReviewPolicySource string

var sunoReviewPolicy = strings.TrimSpace(sunoReviewPolicySource)

var (
	slug     = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)
	language = regexp.MustCompile(`^[a-z]{2,3}(-[a-z0-9]{2,8})*$`)
	clipID   = regexp.MustCompile(`^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$`)
)

type narrationPair struct {
	Language  string `json:"language"`
	Persona   string `json:"persona"`
	Reference string `json:"reference"` // Retain the prior manifest and checkpoint format.
}

func (p narrationPair) key() string { return p.Language + "/" + p.Persona }

type configuration struct {
	BookID              string          `json:"bookId"`
	SourceLanguage      string          `json:"sourceLanguage"`
	Narrations          []narrationPair `json:"narrations"`
	NarrationProvider   string          `json:"narrationProvider,omitempty"`
	AnimatedScenes      bool            `json:"animatedScenes,omitempty"`
	ApprovedImages      []string        `json:"approvedReferenceImages,omitempty"`
	MaxConcurrentAgents int             `json:"maxConcurrentAgents"`
	CodexModel          string          `json:"codexModel,omitempty"`
	ImageModel          string          `json:"imageModel"`
	AudioReviewModel    string          `json:"audioReviewModel"`
	ASRPython           string          `json:"asrPython"`
	ASRModel            string          `json:"asrModel"`
}

func readConfig(path string) (configuration, error) {
	var config configuration
	file, err := os.Open(path)
	if err != nil {
		return config, err
	}
	defer file.Close()
	decoder := json.NewDecoder(file)
	decoder.DisallowUnknownFields()
	config.MaxConcurrentAgents = 4
	if err := decoder.Decode(&config); err != nil {
		return config, err
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return config, fmt.Errorf("config must contain one JSON object")
	}
	if !slug.MatchString(config.BookID) || !language.MatchString(config.SourceLanguage) {
		return config, fmt.Errorf("config requires a slug bookId and lowercase sourceLanguage tag")
	}
	if len(config.Narrations) == 0 || config.MaxConcurrentAgents <= 0 {
		return config, fmt.Errorf("config requires narration pairs and a positive maxConcurrentAgents")
	}
	if config.NarrationProvider == "" {
		config.NarrationProvider = "suno"
	}
	if config.NarrationProvider != "suno" && config.NarrationProvider != "codex" {
		return config, fmt.Errorf("narrationProvider must be codex or suno")
	}
	seen := map[string]bool{}
	for _, pair := range config.Narrations {
		if !language.MatchString(pair.Language) || !slug.MatchString(pair.Persona) || seen[pair.key()] {
			return config, fmt.Errorf("invalid or duplicate narration pair %s", pair.key())
		}
		seen[pair.key()] = true
	}
	if config.AnimatedScenes && !targetLanguages(config)[config.SourceLanguage] {
		return config, fmt.Errorf("animated scenes require narration in the source language")
	}
	if len(config.ApprovedImages) > 8 {
		return config, fmt.Errorf("provide up to eight approved reference images")
	}
	if config.ImageModel == "" {
		config.ImageModel = "gpt-image-2.5-sunburst"
	}
	if config.AudioReviewModel == "" {
		config.AudioReviewModel = "gpt-6.3-astra"
	}
	if config.ASRPython == "" {
		config.ASRPython = "python3"
	} else if strings.Contains(config.ASRPython, "/") && !filepath.IsAbs(config.ASRPython) {
		config.ASRPython, err = filepath.Abs(filepath.Join(filepath.Dir(path), config.ASRPython))
		if err != nil {
			return config, err
		}
	}
	if config.ASRModel == "" {
		config.ASRModel = "medium"
	} else if strings.Contains(config.ASRModel, "/") && !filepath.IsAbs(config.ASRModel) {
		config.ASRModel, err = filepath.Abs(filepath.Join(filepath.Dir(path), config.ASRModel))
		if err != nil {
			return config, err
		}
	}
	return config, nil
}

func newRun(project, manuscript, configPath string) (*runState, error) {
	config, err := readConfig(configPath)
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(project, runtimeDirectory, "runs")
	if override := os.Getenv("BOOK_ONBOARD_RUNS_DIR"); override != "" {
		dir, err = filepath.Abs(override)
		if err != nil {
			return nil, err
		}
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	root, err := os.MkdirTemp(dir, config.BookID+"-")
	if err != nil {
		return nil, err
	}
	created := false
	defer func() {
		if !created {
			os.RemoveAll(root)
		}
	}()
	state := &runState{root: root, data: manifest{RunID: filepath.Base(root), Version: 1, Config: config, SourceName: filepath.Base(manuscript), Stages: map[string]stage{}}}
	sourcePath := filepath.Join("input", "manuscript"+strings.ToLower(filepath.Ext(manuscript)))
	if err := copyInput(manuscript, filepath.Join(root, sourcePath)); err != nil {
		return nil, err
	}
	state.data.Source, err = state.artifact(sourcePath)
	if err != nil {
		return nil, err
	}
	for i, path := range config.ApprovedImages {
		if !filepath.IsAbs(path) {
			path = filepath.Join(filepath.Dir(configPath), path)
		}
		file, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		info, statErr := file.Stat()
		shape, format, decodeErr := image.DecodeConfig(file)
		file.Close()
		if statErr != nil || decodeErr != nil || !info.Mode().IsRegular() || info.Size() > 10<<20 ||
			shape.Width > 8192 || shape.Height > 8192 || (format != "jpeg" && format != "png") {
			return nil, fmt.Errorf("reference %q must be a PNG or JPEG up to 10 MiB and 8192 pixels per dimension", path)
		}
		rel := filepath.Join("input", fmt.Sprintf("reference-%02d.%s", i+1, format))
		if err := copyInput(path, filepath.Join(root, rel)); err != nil {
			return nil, err
		}
		ref, err := state.artifact(rel)
		if err != nil {
			return nil, err
		}
		state.data.Refs = append(state.data.Refs, ref)
	}
	// The config snapshot refers to the copies inside the run.
	state.data.Config.ApprovedImages = nil
	if err := writeJSON(filepath.Join(root, "manifest.json"), state.data); err != nil {
		return nil, err
	}
	created = true
	return state, nil
}

func loadRun(root string) (*runState, error) {
	path, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	state := &runState{root: path}
	if err := readJSON(filepath.Join(path, "manifest.json"), &state.data); err != nil {
		return nil, err
	}
	if state.data.Version != 1 || state.data.RunID == "" || state.data.Stages == nil || state.data.Config.MaxConcurrentAgents <= 0 {
		return nil, fmt.Errorf("unsupported or incomplete run manifest")
	}
	// The original animated preset recorded three subscription personas with
	// empty references. Older workers dropped the preset flags on save.
	config := &state.data.Config
	if config.NarrationProvider == "" && len(config.Narrations) > 0 && !slices.ContainsFunc(config.Narrations, func(pair narrationPair) bool {
		return pair.Persona != "codex-subscription" || pair.Reference != ""
	}) {
		config.NarrationProvider = "codex"
		config.AnimatedScenes = true
	}
	for name, item := range state.data.Stages {
		if item.SunoReviewPolicy != sunoReviewPolicy && (item.Approval != nil || len(item.PendingDownloads) > 0) {
			item.Approval, item.PendingDownloads = nil, nil
			state.data.Stages[name] = item
		}
	}
	return state, nil
}

type approvalsList []string

func (a *approvalsList) String() string { return strings.Join(*a, ", ") }
func (a *approvalsList) Set(value string) error {
	if !clipID.MatchString(value) {
		return fmt.Errorf("expected a Suno clip UUID")
	}
	*a = append(*a, value)
	return nil
}

func verifyApprovedClips(s *runState, ids []string) error {
	for _, id := range ids {
		found := false
		for _, stage := range s.data.Stages {
			if slices.Contains(stage.PendingDownloads, id) || (stage.Approval != nil && stage.Approval.ClipID == id) {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("clip %s has no pending approval in this run; check status", id)
		}
	}
	return nil
}

func cli(ctx context.Context, args []string) (err error) {
	project, err := os.Getwd()
	if err != nil {
		return err
	}
	if len(args) == 0 || slices.Contains([]string{"-h", "--help", "help"}, args[0]) {
		fmt.Println(usage)
		return nil
	}
	if len(args) < 2 {
		return errors.New(usage)
	}
	action, path := args[0], args[1]
	flags := flag.NewFlagSet(action, flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	var config, base, picture string
	var approvals approvalsList
	var plain bool
	switch action {
	case "run", "prepare":
		flags.BoolVar(&plain, "plain-codex", false, "use the regular signed-in Codex profile")
		flags.StringVar(&config, "config", "", "configuration JSON")
	case "resume":
		flags.BoolVar(&plain, "plain-codex", false, "use the regular signed-in Codex profile")
		flags.Var(&approvals, "approve-download", "authorize a pending Suno download credit")
	case "animate":
		flags.BoolVar(&plain, "plain-codex", false, "use the regular signed-in Codex profile")
		flags.StringVar(&base, "base", "", "verified bundle index checksum")
		flags.StringVar(&picture, "picture", "", "generate motion for one approved bundle illustration")
	case "status":
	default:
		return errors.New(usage)
	}
	if err := flags.Parse(args[2:]); err != nil {
		return err
	}
	if flags.NArg() > 0 || (action == "run" || action == "prepare") && config == "" {
		return errors.New(usage)
	}
	if action == "status" {
		state, err := loadRun(path)
		if err != nil {
			return err
		}
		active, err := running(state.root)
		if err != nil {
			return err
		}
		if !active {
			for name, item := range state.data.Stages {
				if item.Status == "running" {
					item.Status = "interrupted"
					state.data.Stages[name] = item
				}
			}
		}
		encode := json.NewEncoder(os.Stdout)
		encode.SetIndent("", "  ")
		return encode.Encode(state.data)
	}
	var state *runState
	if action == "run" || action == "prepare" {
		state, err = newRun(project, path, config)
	} else {
		state, err = loadRun(path)
	}
	if err != nil {
		return err
	}
	if action == "prepare" {
		if plain {
			state.data.CodexTransport = "plain-codex"
			if err := writeJSON(filepath.Join(state.root, "manifest.json"), state.data); err != nil {
				return err
			}
		}
		fmt.Println(state.root)
		return nil
	}
	unlock, err := lockRun(state.root)
	if err != nil {
		return err
	}
	defer unlock()
	if action == "resume" || action == "animate" {
		state, err = loadRun(state.root)
		if err != nil {
			return err
		}
	}
	if action == "animate" {
		return animateBundle(ctx, project, state, base, picture, plain)
	}
	if state.data.BundleRevision != "" {
		return fmt.Errorf("this run uses a verified bundle revision; open it in Review Studio")
	}
	fmt.Fprintln(os.Stderr, "Run directory:", state.root)
	if err := verifyApprovedClips(state, approvals); err != nil {
		return err
	}
	for _, artifact := range append([]artifact{state.data.Source}, state.data.Refs...) {
		if !state.valid(artifact) {
			return fmt.Errorf("run input is missing or has a different hash: %s", artifact.Path)
		}
	}
	sdkDir := os.Getenv("BOOK_ONBOARD_SDK_DIR")
	if sdkDir == "" {
		sdkDir = filepath.Join(project, runtimeDirectory, "sdk")
	}
	if plain && state.data.CodexTransport != "plain-codex" {
		state.data.CodexTransport = "plain-codex"
		if err := writeJSON(filepath.Join(state.root, "manifest.json"), state.data); err != nil {
			return err
		}
	}
	var backend sdk.Backend = codexBackend(sdkDir)
	media := defaultMediaServices()
	if state.data.CodexTransport == "plain-codex" {
		client := &plainCodex{project: project, model: state.data.Config.CodexModel}
		backend, media = client, client
	}
	team, engine, err := newTeam(backend, project, state.data.Config.CodexModel, state.data.Config.MaxConcurrentAgents)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, team.Close()) }()
	b := &bridge{project: project}
	if state.data.Config.NarrationProvider != "codex" {
		b.sunoSlot = make(chan struct{}, 1)
	}
	p := providers{media: media, mix: b.mix, narrate: func(ctx context.Context, request, _ string) error {
		return b.call(ctx, "narrate", request)
	}}
	if err := workflow(ctx, state, engine, p, approvals); err != nil {
		return err
	}
	fmt.Println(filepath.Join(state.root, "bundle", "index.json"))
	return nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := cli(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
