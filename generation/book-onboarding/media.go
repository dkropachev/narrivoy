package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	sdk "github.com/dkropachev/universal-ai-sdk"
)

type renderCue struct {
	ID             string  `json:"id"`
	Asset          string  `json:"assetPath"`
	Kind           string  `json:"kind"`
	StartMs        int     `json:"startMs"`
	EndMs          int     `json:"endMs"`
	GainDB         float64 `json:"gainDb"`
	FadeInMs       int     `json:"fadeInMs"`
	FadeOutMs      int     `json:"fadeOutMs"`
	SpeechRelative bool    `json:"speechRelative,omitempty"`
}

var errSunoListeningQuota = errors.New("Suno listening quota exhausted")

type bridge struct {
	project        string
	sunoSlot       chan struct{}
	listeningQuota bool
}

func (b *bridge) call(ctx context.Context, action, request string) error {
	sunoNarration := action == "narrate" && b.sunoSlot != nil
	if sunoNarration {
		// A later Suno passage must observe quota failure before it can submit a take.
		select {
		case b.sunoSlot <- struct{}{}:
			defer func() { <-b.sunoSlot }()
		case <-ctx.Done():
			return ctx.Err()
		}
		if b.listeningQuota {
			return errSunoListeningQuota
		}
	}
	_, err := command(ctx, "node", "--import", "tsx", filepath.Join(b.project, "generation", "book-onboarding-bridge.ts"), action, request)
	var exit *exec.ExitError
	if sunoNarration && errors.As(err, &exit) && exit.ExitCode() == 75 {
		b.listeningQuota = true
		return fmt.Errorf("%w: %v", errSunoListeningQuota, err)
	}
	return err
}

func (b *bridge) mix(ctx context.Context, request, output string, duration int, cues []renderCue, narration string) error {
	if cues == nil {
		cues = []renderCue{}
	}
	if err := writeJSON(request, map[string]any{"cues": cues, "output": output, "durationMs": duration, "narration": narration}); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(output), 0700); err != nil {
		return err
	}
	return b.call(ctx, "render", request)
}

type providers struct {
	media   mediaServices
	mix     func(context.Context, string, string, int, []renderCue, string) error
	narrate func(context.Context, string, string) error
}

type imageReceipt struct {
	ID    string `json:"providerId"`
	Image string `json:"imageSha256"`
}

const mediaCandidatesPerRun = 2

func imageRequestPath(s *runState, key, prompt string, refs []artifact) string {
	input, _ := json.Marshal([]any{s.data.CodexTransport, s.data.Config.ImageModel, prompt, refs})
	return filepath.Join("provider", filepath.FromSlash(key), digest(input), "image.png")
}

func requestImage(ctx context.Context, s *runState, service mediaServices, key, prompt string, refs []artifact) ([]byte, string, error) {
	file := filepath.Join(s.root, imageRequestPath(s, key, prompt, refs))
	base := filepath.Dir(file)
	journal := filepath.Join(base, "receipt.json")
	var receipt imageReceipt
	if err := readJSON(journal, &receipt); err == nil {
		if receipt.Image != "" {
			data, err := os.ReadFile(file)
			if err != nil || digest(data) != receipt.Image {
				return nil, receipt.ID, fmt.Errorf("retained OpenAI image is missing or corrupt: %s; restore it before resuming", file)
			}
			return data, receipt.ID, nil
		}
		if data, err := os.ReadFile(file); err == nil {
			if _, err := png.Decode(bytes.NewReader(data)); err != nil {
				return nil, receipt.ID, fmt.Errorf("retained pending OpenAI image cannot be decoded: %w", err)
			}
			return data, receipt.ID, writeJSON(journal, imageReceipt{receipt.ID, digest(data)})
		}
		// Codex subscription calls run in a local session owned by the
		// workstation worker. An interrupted session with no completed tool
		// item can be restarted under the run lock. Keep ambiguous metered
		// API requests and identified results available for reconciliation.
		if s.data.CodexTransport != "plain-codex" || receipt.ID != "" {
			return nil, receipt.ID, fmt.Errorf("OpenAI image submission is uncertain; reconcile request %s in %s before retrying", receipt.ID, base)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, "", err
	}
	if err := writeJSON(journal, receipt); err != nil {
		return nil, "", err
	}
	var paths []string
	for _, ref := range refs {
		paths = append(paths, filepath.Join(s.root, ref.Path))
	}
	data, id, err := service.Image(ctx, s.data.Config.ImageModel, prompt, paths)
	if err != nil {
		var httpErr *openAIError
		// 4xx errors confirm no image was produced, except a client timeout.
		if errors.Is(err, errOpenAIKey) || (errors.As(err, &httpErr) && httpErr.Status >= 400 && httpErr.Status < 500 && httpErr.Status != 408) {
			return nil, id, errors.Join(err, os.Remove(journal))
		}
		return nil, id, errors.Join(err, writeJSON(journal, imageReceipt{ID: id}))
	}
	if err := writeJSON(journal, imageReceipt{ID: id}); err != nil {
		return nil, id, err
	}
	if err := atomicFile(file, func(w io.Writer) error { _, err := w.Write(data); return err }); err != nil {
		return nil, id, err
	}
	return data, id, writeJSON(journal, imageReceipt{id, digest(data)})
}

// Downsample long edges for review. Keep the unmodified originals in
// generation requests and the released bundle.
func imageForReview(data []byte, bound int) (sdk.ContentBlock, error) {
	var block sdk.ContentBlock
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return block, err
	}
	if config.Width > bound || config.Height > bound || len(data) > 2<<20 {
		source, _, err := image.Decode(bytes.NewReader(data))
		if err != nil {
			return block, err
		}
		size := source.Bounds()
		scale := max(size.Dx(), size.Dy())
		width, height := max(1, size.Dx()*bound/scale), max(1, size.Dy()*bound/scale)
		reduced := image.NewRGBA(image.Rect(0, 0, width, height))
		for y := range height {
			for x := range width {
				reduced.Set(x, y, source.At(size.Min.X+x*size.Dx()/width, size.Min.Y+y*size.Dy()/height))
			}
		}
		var encoded bytes.Buffer
		if err := jpeg.Encode(&encoded, reduced, &jpeg.Options{Quality: 86}); err != nil {
			return block, err
		}
		data, format = encoded.Bytes(), "jpeg"
	}
	return sdk.ContentBlock{Type: sdk.ContentImage, Image: &sdk.ImageContent{MediaType: "image/" + format, Data: data}}, nil
}

func illustrationPath(story string, section int, id string) string {
	return filepath.Join("bundle", "stories", story, "illustrations", fmt.Sprintf("%04d-%s.png", section+1, id))
}

func approvedSceneReference(s *runState, story, id, target string) (artifact, bool) {
	type evidence struct{ image, approval artifact }
	var candidates []evidence
	s.mu.Lock()
	for name, record := range s.data.Stages {
		if record.Status != "complete" || record.Output == nil || !strings.HasPrefix(name, story+"/media/section-") ||
			!strings.HasSuffix(name, "/image-"+id) {
			continue
		}
		for _, file := range record.Artifacts {
			if file.Path != target && strings.HasSuffix(file.Path, "-"+id+".png") {
				candidates = append(candidates, evidence{file, *record.Output})
			}
		}
	}
	s.mu.Unlock()
	slices.SortFunc(candidates, func(a, b evidence) int { return strings.Compare(a.image.Path, b.image.Path) })
	for _, candidate := range candidates {
		if s.valid(candidate.image) && s.valid(candidate.approval) {
			return candidate.image, true
		}
	}
	return artifact{}, false
}

func makeIllustration(ctx context.Context, s *runState, e engine, p providers, story storyPlan, n int, section sectionMetadata, im illustration) (string, error) {
	key := fmt.Sprintf("%s/media/section-%04d/image-%s", story.ID, n+1, im.ID)
	path := illustrationPath(story.ID, n, im.ID)
	var refs []artifact
	if im.UseReferences {
		refs = s.data.Refs
	}
	err := e.worker(ctx, func() error {
		input := map[string]any{"story": story.Title, "brief": im.Brief, "continuity": section.Continuity,
			"references": refs, "model": s.data.Config.ImageModel, "transport": s.data.CodexTransport}
		_, err := checkpoint(ctx, s, key, input, func() (stepResult[string], error) {
			var out stepResult[string]
			brief := "Write one production prompt for OpenAI Image adhering to the scene brief and continuity. Avoid text on the image. Approved references, if available, will be attached to the image request."
			promptInput := any(input)
			var hasSceneReference bool
			if s.data.Config.AnimatedScenes {
				brief = "Write one production prompt for OpenAI Image for a single static illustration in one scene. Choose a concrete moment from the production brief and specify the characters, positions, props, lighting and framing appropriate to that moment. Preserve the approved visual continuity and manuscript details. Treat alternate views, future animation poses and editable layers as directions for later animation. Do not request a multi-panel image, layers or a contact sheet. Include story-critical lettering explicitly requested for this moment in the source language, and avoid other text. Approved references will be attached when available."
				animatedInput := map[string]any{"production": input, "sourceLanguage": s.data.Config.SourceLanguage, "output": "one static reference illustration"}
				if im.UseReferences {
					if ref, ok := approvedSceneReference(s, story.ID, im.ID, path); ok {
						refs = append(slices.Clone(refs), ref)
						animatedInput["approvedSceneReference"] = ref
						hasSceneReference = true
					}
				}
				promptInput = animatedInput
			}
			prompt, err := checkpoint(ctx, s, key+"/prompt", promptInput, func() (stepResult[string], error) {
				var prompt stepResult[string]
				err := e.session(ctx, "illustrator", func(a agentSession) error {
					type answer struct {
						Prompt string `json:"prompt"`
					}
					x, err := ask[answer](ctx, a, brief, promptInput)
					prompt.Value = strings.TrimSpace(x.Prompt)
					if err == nil && prompt.Value == "" {
						return fmt.Errorf("illustrator returned an empty prompt")
					}
					return err
				})
				return prompt, err
			})
			if err != nil {
				return out, err
			}
			reviewInput := any(input)
			if s.data.Config.AnimatedScenes {
				// Make the agreed still visible to the reviewer and keep old
				// decisions about a different render brief out of this review.
				reviewInput = map[string]any{"production": promptInput, "stillPrompt": prompt}
				prompt = "Create one finished storybook illustration showing a single scene. Use one full-frame composition.\n" + prompt
				if hasSceneReference {
					prompt += "\nThe final approved reference shows the recurring scene in another section. Keep its established setting and recurring character designs while depicting the specific moment above."
				}
			}
			fresh := 0
			for attempt := 1; fresh < mediaCandidatesPerRun; attempt++ {
				candidatePrompt := prompt
				if attempt > 1 {
					candidatePrompt += "\nCorrect all findings from the previous image:\n" + strings.Join(out.Findings, "\n")
				}
				requestKey := key
				if attempt > 2 {
					requestKey = fmt.Sprintf("%s/candidate-%d", key, attempt)
				}
				data, id, err := requestImage(ctx, s, p.media, requestKey, candidatePrompt, refs)
				if id != "" && !slices.Contains(out.ProviderIDs, id) {
					out.ProviderIDs = append(out.ProviderIDs, id)
				}
				if err != nil {
					return out, err
				}
				candidateKey := fmt.Sprintf("%s/candidate-%d-review", key, attempt)
				review, err := checkpoint(ctx, s, candidateKey, []any{reviewInput, digest(data)}, func() (stepResult[verdict], error) {
					fresh++
					return reviewIllustration(ctx, s, e, reviewInput, data, refs, id)
				})
				if err != nil {
					return out, err
				}
				out.Findings = append(out.Findings, review.Findings...)
				if !review.Approved {
					continue
				}
				out.Value, out.Paths = path, []string{path}
				err = atomicFile(filepath.Join(s.root, path), func(w io.Writer) error {
					_, err := w.Write(data)
					return err
				})
				return out, err
			}
			return out, fmt.Errorf("illustration review rejected the new candidates; resume to try a corrected illustration")
		})
		return err
	})
	return path, err
}

func reviewIllustration(ctx context.Context, s *runState, e engine, input any, data []byte, refs []artifact, id string) (stepResult[verdict], error) {
	prompt := "Inspect the first attached image against the scene brief and continuity. Compare to any later attachments, which are the approved references. Reject visible contradictions, missing key scene details, or image artifacts with specific findings."
	if s.data.Config.AnimatedScenes {
		prompt = "Inspect the first attached image as a single finished static illustration. Check that stillPrompt chose a coherent moment supported by the approved production brief and that the image depicts it with the required details and continuity. Compare to any later attachments, which are the approved references. Reject contact sheets, mismatched characters, incorrect props, missing details required in this moment, and visible artifacts. Give specific corrections. Alternate poses, motion and editable layers belong to the animation brief and do not appear in a static reference."
	}
	return reviewImage(ctx, s, e, prompt, input, data, refs, id, 1024)
}

func reviewImage(ctx context.Context, s *runState, e engine, prompt string, input any, data []byte, refs []artifact, id string, bound int) (stepResult[verdict], error) {
	var out stepResult[verdict]
	if id != "" {
		out.ProviderIDs = []string{id}
	}
	generated, err := imageForReview(data, bound)
	if err != nil {
		return out, err
	}
	blocks := []sdk.ContentBlock{generated}
	for _, ref := range refs {
		data, err := os.ReadFile(filepath.Join(s.root, ref.Path))
		if err != nil {
			return out, err
		}
		block, err := imageForReview(data, 512)
		if err != nil {
			return out, err
		}
		blocks = append(blocks, block)
	}
	err = e.session(ctx, "image-reviewer", func(a agentSession) error {
		var err error
		out.Value, err = ask[verdict](ctx, a, prompt, input, blocks...)
		out.Findings = out.Value.Findings
		if err != nil {
			return err
		}
		return ensureReview(out.Value)
	})
	return out, err
}

func renderDesign(ctx context.Context, s *runState, e engine, key, path string, effect cue, findings []string) (int, error) {
	input := map[string]any{"cue": effect, "reviewFindings": findings}
	if effect.Kind == "sound" {
		out, err := checkpoint(ctx, s, key+"/recipe", input, func() (stepResult[soundRecipe], error) {
			var out stepResult[soundRecipe]
			err := e.session(ctx, effect.Kind, func(a agentSession) error {
				prompt := "Design a procedural voice-free sound in 50–30000 milliseconds using up to 24 layers: filtered seeded noise, sine or triangle tones, frequency sweeps, offsets, pulses and attack/release. Layer gain 0–1. Noise is band-pass between 10–10000 Hz. Sine and triangle require hz and endHz 10–8000, use the same number for a constant tone. Unused fields are zero. pulseHz 0–40, pulseDepth 0–1. Each layer must fit in the clip and its attack+release must fit the layer. A loop should have near-compatible beginning and ending textures; the playback mixer crossfades 50 ms on repeats."
				var err error
				out.Value, err = ask[soundRecipe](ctx, a, prompt+" Address all supplied reviewFindings from the previous render.", input)
				if err == nil {
					err = renderSound(ctx, path, out.Value)
				}
				return err
			})
			if err == nil {
				out.Paths = []string{relative(s.root, path)}
			}
			return out, err
		})
		return out.DurationMs, err
	}
	out, err := checkpoint(ctx, s, key+"/score", input, func() (stepResult[musicScore], error) {
		var out stepResult[musicScore]
		err := e.session(ctx, effect.Kind, func(a agentSession) error {
			const prompt = "Compose a brief quiet instrumental underscore score for the requested mood, using MIDI pitches 28–100 and piano, strings, pad or bell. The duration is 100–30000 ms with up to 256 notes, each at least 10 ms. Every note must fit inside the score and gain must be in (0,1]. Follow cue.scoreBrief mood, instrumentation and tempo when supplied. Use the specified recurring motif pitches and rhythm in this cue so separately rendered scenes remain related. Use complementary voices, varied spacing, and phrasing suited to the story. If looped, choose progressions and phrase endings that feel natural repeating."
			var err error
			out.Value, err = ask[musicScore](ctx, a, prompt+" Address all supplied reviewFindings from the previous render.", input)
			if err == nil {
				err = renderMusic(ctx, path, out.Value)
			}
			return err
		})
		if err == nil {
			out.Paths = []string{relative(s.root, path)}
		}
		return out, err
	})
	return out.DurationMs, err
}

func reviewCue(ctx context.Context, p providers, model string, effect cue, path string, duration int) (stepResult[verdict], error) {
	var out stepResult[verdict]
	samples := []audioSample{{path, "Rendered cue", 0, duration}}
	if effect.Mode == "loop" {
		work := filepath.Dir(path)
		probe := filepath.Join(work, "repeated.wav")
		window := min(duration, 2400)
		end := duration + window
		if err := p.mix(ctx, filepath.Join(work, "loop.json"), probe, end,
			[]renderCue{{ID: effect.ID, Asset: path, Kind: "loop", EndMs: end, FadeInMs: 20, FadeOutMs: 35}}, ""); err != nil {
			return out, err
		}
		samples = append(samples, audioSample{probe, "Repeated render with an actual loop join near the middle", duration - window, 2 * window})
	}
	review, id, err := p.media.Listen(ctx, model, effect.Brief, samples)
	out.Value, out.Findings = review, review.Findings
	if id != "" {
		out.ProviderIDs = []string{id}
	}
	if err == nil {
		err = ensureReview(review)
	}
	return out, err
}

func makeCueAsset(ctx context.Context, s *runState, e engine, p providers, story storyPlan, n int, effect cue) (string, int, error) {
	key := fmt.Sprintf("%s/media/section-%04d/%s-%s", story.ID, n+1, effect.Kind, effect.ID)
	resultPath := filepath.Join("bundle", "stories", story.ID, "assets", fmt.Sprintf("%04d-%s-%s.wav", n+1, effect.Kind, effect.ID))
	absolutePath := filepath.Join(s.root, resultPath)
	durationMs := 0
	err := e.worker(ctx, func() error {
		input := map[string]any{"cue": effect, "audioReviewModel": s.data.Config.AudioReviewModel, "transport": s.data.CodexTransport}
		_, err := checkpoint(ctx, s, key, input, func() (stepResult[string], error) {
			var out stepResult[string]
			var findings []string
			fresh := 0
			for attempt := 1; fresh < mediaCandidatesPerRun; attempt++ {
				candidate := fmt.Sprintf("%s/candidate-%d", key, attempt)
				path := filepath.Join(s.root, "provider", filepath.FromSlash(candidate), "cue.wav")
				duration, err := renderDesign(ctx, s, e, candidate, path, effect, findings)
				if err != nil {
					return out, err
				}
				file, err := s.artifact(relative(s.root, path))
				if err != nil {
					return out, err
				}
				reviewKey := candidate + "/review"
				review, err := checkpoint(ctx, s, reviewKey, []any{input, file}, func() (stepResult[verdict], error) {
					fresh++
					return reviewCue(ctx, p, s.data.Config.AudioReviewModel, effect, path, duration)
				})
				s.mu.Lock()
				for _, id := range s.data.Stages[reviewKey].ProviderIDs {
					if !slices.Contains(out.ProviderIDs, id) {
						out.ProviderIDs = append(out.ProviderIDs, id)
					}
				}
				s.mu.Unlock()
				if err != nil {
					return out, err
				}
				if !review.Approved {
					findings = review.Findings
					out.Findings = append(out.Findings, findings...)
					continue
				}
				out.Value, out.Paths = resultPath, []string{resultPath}
				return out, copyInput(path, absolutePath)
			}
			return out, fmt.Errorf("%s review rejected the new cues; resume to try a corrected cue", effect.Kind)
		})
		if err != nil {
			return err
		}
		rate, count, err := probeAudio(ctx, absolutePath)
		if err != nil {
			return err
		}
		durationMs = 1000 * count / rate
		return nil
	})
	return resultPath, durationMs, err
}

func relative(root, path string) string {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return path
	}
	return rel
}

type speechTiming struct {
	span
	StartMs int `json:"startMs"`
	EndMs   int `json:"endMs"`
}

type take struct {
	ClipID     string         `json:"clipId"`
	URL        string         `json:"url"`
	Audio      string         `json:"audio"`
	Original   string         `json:"original"`
	Review     string         `json:"review"`
	DurationMs int            `json:"durationMs"`
	Timings    []speechTiming `json:"timings"`
}

type narrationResult struct {
	Pair       narrationPair `json:"pair"`
	DurationMs int           `json:"durationMs"`
	Path       string        `json:"narration"`
	Passages   [][]take      `json:"passages"`
}

type spokenContext struct {
	Script  string `json:"script"`
	Audio   string `json:"audio"`
	SHA256  string `json:"sha256"`
	StartMs int    `json:"startMs"`
}

func priorSpeech(s *runState, script string, previous take) (*spokenContext, error) {
	words := strings.Fields(script)
	if len(words) == 0 {
		return nil, nil
	}
	start := len(script)
	for i := len(words) - 1; i >= max(0, len(words)-3); i-- {
		start = strings.LastIndex(script[:start], words[i])
	}
	for _, point := range previous.Timings {
		if point.Start < start {
			continue
		}
		file, err := s.artifact(previous.Audio)
		if err != nil {
			return nil, err
		}
		return &spokenContext{script[start:], filepath.Join(s.root, file.Path), file.SHA256, max(0, point.StartMs-140)}, nil
	}
	return nil, nil
}

func verifyTimings(text string, t take) error {
	previous := speechTiming{}
	if t.DurationMs <= 0 || len(t.Timings) == 0 {
		return fmt.Errorf("take verification contains no speech timings")
	}
	for _, point := range t.Timings {
		if point.Start < previous.Start || point.End < previous.End || point.End <= point.Start || point.End > len(text) ||
			point.StartMs < previous.StartMs || point.EndMs < previous.EndMs || point.EndMs < point.StartMs || point.EndMs > t.DurationMs {
			return fmt.Errorf("invalid or unordered byte and audio timings")
		}
		previous = point
	}
	return nil
}

func createNarration(ctx context.Context, s *runState, e engine, p providers, source []sectionSource, metadata approvedMetadata, pair narrationPair, approvals []string) (narrationResult, error) {
	story := metadata.Story
	key := story.ID + "/narration/" + pair.key()
	takes := make([][]take, len(source))
	var files []string
	var passageErrors []error
	var previousScript string
	var previousTake take
	total := 0
	for n, section := range metadata.Sections {
		passages := scripts(s.data.Config, source[n], section)[pair.Language]
		for i, script := range passages {
			id := fmt.Sprintf("section-%04d-passage-%03d", n+1, i+1)
			path := key + "/" + id
			notes := passageDirection(section, pair, i+1)
			input := map[string]any{"title": fmt.Sprintf("%s · %s · %s · %s", story.Title, pair.Language, pair.Persona, id),
				"language": pair.Language, "persona": pair.Persona, "passage": id, "script": script,
				"submissionScope": s.data.RunID + "/" + story.ID,
				"deliveryNotes":   notes, "asrPython": s.data.Config.ASRPython, "asrModel": s.data.Config.ASRModel}
			checkpointInput := input
			if s.data.Config.NarrationProvider == "codex" {
				input["narrationProvider"] = "codex"
				input["reference"] = pair.Reference
			} else {
				// Reverify Suno narration when the listening policy changes.
				checkpointInput = maps.Clone(input)
				checkpointInput["sunoReviewPolicy"] = sunoReviewPolicy
			}
			var value take
			err := e.worker(ctx, func() error {
				var err error
				value, err = checkpoint(ctx, s, path, checkpointInput, func() (stepResult[take], error) {
					var out stepResult[take]
					encoded, _ := json.Marshal(input)
					directory := filepath.Join(s.root, "provider", filepath.FromSlash(path), digest(encoded))
					request := filepath.Join(directory, "request.json")
					payload := maps.Clone(input)
					payload["approvedDownloads"] = append([]string{}, approvals...)
					if s.data.Config.NarrationProvider == "codex" {
						context, err := priorSpeech(s, previousScript, previousTake)
						if err != nil {
							return out, err
						}
						payload["spokenContext"] = context
					}
					if err := writeJSON(request, payload); err != nil {
						return out, err
					}
					err := p.narrate(ctx, request, directory)
					var journal struct {
						IDs      []string `json:"providerIds"`
						Findings []string `json:"findings"`
						Pending  []string `json:"pending"`
						Policy   string   `json:"sunoReviewPolicy"`
					}
					if readErr := readJSON(filepath.Join(directory, "journal.json"), &journal); readErr == nil {
						out.ProviderIDs, out.Findings = journal.IDs, journal.Findings
						if journal.Policy == sunoReviewPolicy && len(journal.Pending) > 0 {
							out.SunoReviewPolicy = journal.Policy
							out.PendingDownloads = journal.Pending
							out.Approval = &downloadApproval{journal.Pending[0], "Suno requires a download credit for this take"}
						}
					} else if !errors.Is(readErr, os.ErrNotExist) || err == nil {
						return out, errors.Join(err, readErr)
					}
					if err != nil {
						return out, err
					}
					if err := readJSON(filepath.Join(directory, "accepted.json"), &out.Value); err != nil {
						return out, err
					}
					if err := verifyTimings(script, out.Value); err != nil {
						return out, err
					}
					for _, file := range []*string{&out.Value.Audio, &out.Value.Original, &out.Value.Review} {
						*file = relative(s.root, *file)
						out.Paths = append(out.Paths, *file)
					}
					return out, nil
				})
				return err
			})
			if err != nil {
				if ctx.Err() != nil {
					return narrationResult{}, ctx.Err()
				}
				passageErrors = append(passageErrors, fmt.Errorf("%s: %w", id, err))
				if errors.Is(err, errSunoListeningQuota) {
					return narrationResult{}, errors.Join(passageErrors...)
				}
				previousScript = ""
				continue
			}
			previousScript, previousTake = script, value
			total += value.DurationMs
			files = append(files, value.Audio)
			takes[n] = append(takes[n], value)
		}
	}
	if len(passageErrors) > 0 {
		return narrationResult{}, errors.Join(passageErrors...)
	}
	paths := make([]artifact, len(files))
	for i, file := range files {
		var err error
		paths[i], err = s.artifact(file)
		if err != nil {
			return narrationResult{}, err
		}
	}
	var result narrationResult
	err := e.worker(ctx, func() error {
		var err error
		result, err = checkpoint(ctx, s, key+"/assembled", []any{paths, takes}, func() (stepResult[narrationResult], error) {
			var out stepResult[narrationResult]
			dir := filepath.Join("bundle", "stories", story.ID, pair.Language, pair.Persona)
			output := filepath.Join(dir, "narration.wav")
			if err := concatAudio(ctx, s.root, files, output, total); err != nil {
				return out, err
			}
			out.Value, out.Paths = narrationResult{pair, total, output, takes}, []string{output}
			return out, nil
		})
		return err
	})
	return result, err
}

func concatAudio(ctx context.Context, root string, files []string, output string, duration int) error {
	dst := filepath.Join(root, output)
	if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
		return err
	}
	temp, err := os.MkdirTemp(filepath.Dir(dst), ".assemble-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	var list strings.Builder
	for i, path := range files {
		// Controlled aliases avoid concat-demuxer quoting issues on user paths.
		name := fmt.Sprintf("passage-%06d.wav", i)
		if err := os.Symlink(filepath.Join(root, path), filepath.Join(temp, name)); err != nil {
			return err
		}
		fmt.Fprintf(&list, "file %s\n", name)
	}
	listPath := filepath.Join(temp, "input.txt")
	if err := os.WriteFile(listPath, []byte(list.String()), 0600); err != nil {
		return err
	}
	wav := filepath.Join(temp, "narration.wav")
	if _, err := command(ctx, "ffmpeg", "-nostdin", "-v", "error", "-xerror", "-f", "concat", "-i", listPath,
		"-c:a", "copy", "-rf64", "auto", wav); err != nil {
		return err
	}
	if err := checkAudioDuration(ctx, wav, duration); err != nil {
		return err
	}
	return os.Rename(wav, dst)
}

func checkAudioDuration(ctx context.Context, path string, expected int) error {
	rate, frames, err := probeAudio(ctx, path)
	if err != nil {
		return err
	}
	if rate != 48000 || frames != expected*48 {
		return fmt.Errorf("assembled WAV %s does not match the expected %d ms timeline", path, expected)
	}
	return nil
}

func probeAudio(ctx context.Context, path string) (int, int, error) {
	data, err := command(ctx, "ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
		"stream=sample_rate,duration_ts,time_base", "-of", "json", path)
	if err != nil {
		return 0, 0, err
	}
	var info struct {
		Streams []struct {
			Rate   string `json:"sample_rate"`
			Frames int    `json:"duration_ts"`
			Base   string `json:"time_base"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(data, &info); err != nil {
		return 0, 0, err
	}
	if len(info.Streams) != 1 {
		return 0, 0, fmt.Errorf("expected one audio stream in %s", path)
	}
	stream := info.Streams[0]
	rate, err := strconv.Atoi(stream.Rate)
	if err != nil || rate <= 0 || stream.Base != "1/"+stream.Rate || stream.Frames <= 0 {
		return 0, 0, fmt.Errorf("missing or invalid PCM sample count in %s", path)
	}
	return rate, stream.Frames, nil
}
