package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	sdk "github.com/dkropachev/universal-ai-sdk"
)

type fixture struct {
	t                                                  *testing.T
	state                                              *runState
	mu                                                 sync.Mutex
	active, max, activeMedia                           int
	mixed                                              bool
	images, listens, submissions, narratorCalls, seams int
	reviews                                            map[string]int
	authors                                            map[string]map[string]bool
	liveReviewIDs                                      map[string]bool
	approvalRound                                      map[string]int
	edit                                               func(context.Context, editorialCall, any) (any, error)
	startAgent                                         func(context.Context) error
	pause                                              bool
	waiting                                            chan struct{}
	png                                                []byte
}

func (f *fixture) enter(media bool) func() {
	f.mu.Lock()
	f.active++
	f.max = max(f.max, f.active)
	if media {
		f.activeMedia++
	}
	if f.activeMedia > 0 && f.activeMedia < f.active {
		f.mixed = true
	}
	f.mu.Unlock()
	return func() {
		f.mu.Lock()
		f.active--
		if media {
			f.activeMedia--
		}
		f.mu.Unlock()
	}
}

func (f *fixture) ValidateContent(sdk.Request) error { return nil }

func (f *fixture) Start(ctx context.Context, _ sdk.Request) error {
	f.enter(false)
	if f.startAgent != nil {
		return f.startAgent(ctx)
	}
	return nil
}
func (f *fixture) CloseAgent(context.Context, string) error {
	f.mu.Lock()
	f.active--
	f.mu.Unlock()
	return nil
}

type editorialCall struct {
	role, story, agentID, continuity string
	section, revision                int
	rules                            []string
	draftRules                       []string
	findings                         []string
	stillPrompt                      string
	imageReviewPrompt                string
	imageBrief                       string
	imageReferences                  int
}

func (f *fixture) Run(ctx context.Context, request sdk.Request, _ func(sdk.Event)) (sdk.Response, error) {
	if len(request.Content) == 0 {
		return sdk.Response{}, fmt.Errorf("no prompt content")
	}
	prompt, arguments, _ := strings.Cut(request.Content[0].Text, "\n\nInput JSON:\n")
	var in struct {
		Story       string           `json:"story"`
		Excerpt     string           `json:"excerpt"`
		Source      sectionSource    `json:"source"`
		Chunk       int              `json:"chunkNumber"`
		Seam        int              `json:"seamByte"`
		Section     int              `json:"sectionNumber"`
		Prior       *sectionMetadata `json:"priorSection"`
		Candidate   sectionMetadata  `json:"candidate"`
		Continuity  string           `json:"previousContinuity"`
		Rules       []string         `json:"bookRules"`
		DraftRules  []string         `json:"draftBookRules"`
		Findings    []string         `json:"reviewFindings"`
		StillPrompt string           `json:"stillPrompt"`
		Brief       string           `json:"brief"`
	}
	if err := json.Unmarshal([]byte(arguments), &in); err != nil {
		return sdk.Response{}, err
	}
	call := editorialCall{story: in.Story, agentID: request.AgentID, continuity: in.Continuity, section: in.Section,
		rules: in.Rules, draftRules: in.DraftRules, findings: in.Findings, stillPrompt: in.StillPrompt}
	var out any
	switch {
	case strings.HasPrefix(prompt, "Identify structural"):
		boundaries := []transition{}
		for _, datum := range []struct{ Heading, Kind, Title string }{
			{"FRONT MATTER", "front", "Editorial note"}, {"STORY ONE", "story", "Story One"},
			{"STORY TWO", "story", "Story Two"}, {"CHAPTER II", "section", "Chapter II"}, {"BACK MATTER", "back", "Credits"},
		} {
			if idx := strings.Index(in.Excerpt, datum.Heading); idx >= 0 {
				boundaries = append(boundaries, transition{idx, datum.Heading, datum.Kind, datum.Title})
			}
		}
		out = proposals{boundaries}
	case strings.HasPrefix(prompt, "Reconcile"):
		if in.Seam < 1 || len(in.Excerpt) > 6400 {
			return sdk.Response{}, fmt.Errorf("unbounded or empty seam")
		}
		f.mu.Lock()
		f.seams++
		f.mu.Unlock()
		boundaries := []transition{}
		if at := strings.Index(in.Excerpt, "CHAPTER II"); at >= 0 {
			boundaries = append(boundaries, transition{at, "CHAPTER II", "section", "Chapter II"})
		}
		if at := strings.Index(in.Excerpt, "BACK MATTER"); at >= 0 {
			boundaries = append(boundaries, transition{at, "BACK MATTER", "back", "Credits"})
		}
		out = proposals{boundaries}
	case strings.HasPrefix(prompt, "Prepare production"):
		call.role = "author"
		f.mu.Lock()
		if f.authors[in.Story] == nil {
			f.authors[in.Story] = map[string]bool{}
		}
		f.authors[in.Story][request.AgentID] = true
		f.mu.Unlock()
		translation := []string{"La campana sonó. El gato hizo una pausa."}
		withCue := strings.Contains(in.Source.Passages[0], "The bell rang")
		english := anchor{1, "The bell", 0}
		spanish := anchor{1, "La campana", 0}
		cues := []cue{}
		if withCue {
			cues = append(cues, cue{ID: "bell", Kind: "sound", Brief: "A short bell rings.", Evidence: english, Mode: "one-shot", DurationMs: 200, GainDB: -17,
				Anchors: []languageAnchors{{"en", english, anchor{}}, {"es", spanish, anchor{}}}},
				cue{ID: "strings", Kind: "music", Brief: "Quiet reflective support for the cat's pause.", Evidence: anchor{1, "cat paused", 0}, Mode: "loop", GainDB: -21, SceneID: "cat",
					Anchors: []languageAnchors{{"en", english, anchor{1, "paused", 0}}, {"es", spanish, anchor{1, "pausa", 0}}}})
		}
		continuity := "revision-0"
		if in.Prior != nil {
			call.role = "fixer"
			continuity = in.Prior.Continuity + "-fix"
			call.revision = strings.Count(continuity, "-fix")
		}
		scene := productionScene{ID: "cat", IllustrationID: "cat", Voice: performance{"soft", "even", "brief", "light"},
			Composition: "Cat in golden light.", Continuity: "Keep the cat's coat consistent.",
			Ranges: []languageAnchors{{"en", anchor{1, in.Source.Passages[0], 1}, anchor{1, in.Source.Passages[0], 1}},
				{"es", anchor{1, translation[0], 1}, anchor{1, translation[0], 1}}}}
		if withCue {
			scene.Score = &scoreBrief{"reflective", []string{"strings"}, 64, "C4 E4 G4"}
		}
		out = sectionMetadata{Continuity: continuity, Scenes: []string{"The cat listens."}, ProductionScenes: []productionScene{scene}, PerformanceCues: []performanceCue{},
			Illustrations: []illustration{{"cat", "A quiet cat in golden light.", false}}, Cues: cues,
			Editions: []edition{{"es", translation}},
			Delivery: []delivery{{"en", "voice-a", "Soft, with a pause."}, {"es", "voice-b", "Suave, con una pausa."}}}
	case strings.HasPrefix(prompt, "Review the production"):
		call.role = "reviewer"
		call.revision = strings.Count(in.Candidate.Continuity, "-fix")
		f.mu.Lock()
		f.reviews[in.Story]++
		if f.liveReviewIDs[request.AgentID] {
			f.mu.Unlock()
			return sdk.Response{}, fmt.Errorf("a reviewer session was reused across revisions")
		}
		f.liveReviewIDs[request.AgentID] = true
		f.mu.Unlock()
		round, configured := f.approvalRound[in.Story]
		if !configured {
			round = 3
		}
		review := productionReview{verdict{true, []string{}}, []string{}}
		if call.revision < round {
			review.verdict = verdict{false, []string{"Check the scene continuity."}}
		}
		out = review
	case strings.HasPrefix(prompt, "Write one production"):
		out = map[string]string{"prompt": "Draw the cat in golden light."}
	case strings.HasPrefix(prompt, "Inspect the first"):
		call.role = "image-reviewer"
		call.imageReviewPrompt = prompt
		call.imageBrief = in.Brief
		if len(request.Content) < 2 || request.Content[1].Image == nil {
			return sdk.Response{}, fmt.Errorf("illustration reviewer did not receive the actual image")
		}
		imageBytes := request.Content[1].Image.Data
		if strings.Contains(prompt, "after chroma keying") {
			sprite, err := png.Decode(bytes.NewReader(imageBytes))
			if err != nil || sprite.Bounds().Dx() != 3 || sprite.Bounds().Dy() != 3 {
				return sdk.Response{}, fmt.Errorf("sprite reviewer needs the cropped fixture: %v", err)
			}
			if matte := color.RGBAModel.Convert(sprite.At(0, 0)); matte != (color.RGBA{R: 248, G: 239, B: 218, A: 255}) {
				return sdk.Response{}, fmt.Errorf("sprite must be reviewed over opaque paper, got %v", matte)
			}
		} else if !bytes.Equal(imageBytes, f.png) {
			return sdk.Response{}, fmt.Errorf("illustration reviewer did not receive the actual image")
		}
		call.imageReferences = len(request.Content) - 2
		out = verdict{true, []string{}}
	case strings.HasPrefix(prompt, "Design a procedural"):
		call.role = "sound"
		out = soundRecipe{1, 160, []soundLayer{{Wave: "sine", StartMs: 0, DurationMs: 160, Gain: .5, Hz: 1500, EndHz: 1300, AttackMs: 20, ReleaseMs: 120}}}
	case strings.HasPrefix(prompt, "Compose a brief"):
		out = musicScore{500, []musicNote{{"pad", 55, 0, 500, .2}, {"piano", 62, 70, 380, .15}}}
	default:
		return sdk.Response{}, fmt.Errorf("unknown prompt %q", prompt)
	}
	if call.role != "" && f.edit != nil {
		var err error
		out, err = f.edit(ctx, call, out)
		if err != nil {
			return sdk.Response{}, err
		}
	}
	data, err := json.Marshal(out)
	return sdk.Response{Structured: data}, err
}

func (f *fixture) Image(_ context.Context, _, _ string, _ []string) ([]byte, string, error) {
	done := f.enter(true)
	defer done()
	if !f.metadataReleased() {
		return nil, "", fmt.Errorf("image requested before metadata approval")
	}
	f.mu.Lock()
	f.images++
	f.mu.Unlock()
	return f.png, "image-fixture", nil
}

func (f *fixture) Listen(ctx context.Context, _, _ string, audio []audioSample) (verdict, string, error) {
	done := f.enter(true)
	defer done()
	if !f.metadataReleased() {
		return verdict{}, "", fmt.Errorf("audio requested before metadata approval")
	}
	for _, sample := range audio {
		if _, err := command(ctx, "ffprobe", "-v", "error", "-show_entries", "stream=sample_rate", "-of", "csv=p=0", sample.Path); err != nil {
			return verdict{}, "", err
		}
	}
	f.mu.Lock()
	f.listens++
	f.mu.Unlock()
	return verdict{true, []string{}}, "audio-fixture", nil
}

func (f *fixture) metadataReleased() bool {
	f.state.mu.Lock()
	defer f.state.mu.Unlock()
	for name, stage := range f.state.data.Stages {
		if strings.HasSuffix(name, "/metadata/approval") && stage.Status == "complete" {
			return true
		}
	}
	return false
}

const sampleClip = "11111111-2222-4333-8444-555555555555"

func (f *fixture) narrate(ctx context.Context, file, dir string) error {
	done := f.enter(true)
	defer done()
	if !f.metadataReleased() {
		return fmt.Errorf("narration requested before approval")
	}
	f.mu.Lock()
	f.narratorCalls++
	f.mu.Unlock()
	var input struct {
		Language  string   `json:"language"`
		Script    string   `json:"script"`
		Approvals []string `json:"approvedDownloads"`
	}
	if err := readJSON(file, &input); err != nil {
		return err
	}
	if input.Approvals == nil {
		return fmt.Errorf("download approvals must be encoded as an array")
	}
	submission := filepath.Join(dir, "submission.json")
	_, err := os.Stat(submission)
	isNew := errors.Is(err, os.ErrNotExist)
	if isNew {
		f.mu.Lock()
		f.submissions++
		f.mu.Unlock()
		if err := writeJSON(submission, map[string]string{"clip": sampleClip}); err != nil {
			return err
		}
	}
	journal := map[string]any{"providerIds": []string{sampleClip}}
	if f.pause && input.Language == "es" {
		if isNew {
			close(f.waiting)
			<-ctx.Done()
			if err := writeJSON(filepath.Join(dir, "journal.json"), journal); err != nil {
				return err
			}
			return ctx.Err()
		}
		if len(input.Approvals) == 0 {
			journal["pending"] = []string{sampleClip}
			journal["sunoReviewPolicy"] = sunoReviewPolicy
			if err := writeJSON(filepath.Join(dir, "journal.json"), journal); err != nil {
				return err
			}
			return fmt.Errorf("download approval needed")
		}
	}
	if err := writeJSON(filepath.Join(dir, "journal.json"), journal); err != nil {
		return err
	}
	duration := 1800
	if input.Language == "es" {
		duration = 2300
	}
	path := filepath.Join(dir, "passage.wav")
	if _, err := command(ctx, "ffmpeg", "-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=280:sample_rate=48000", "-t", seconds(duration), path); err != nil {
		return err
	}
	var timings []speechTiming
	for at, char := range input.Script {
		end := at + utf8.RuneLen(char)
		timings = append(timings, speechTiming{span{at, end}, 100 + at*(duration-200)/len(input.Script), 100 + end*(duration-200)/len(input.Script)})
	}
	value := take{sampleClip, "https://suno.com/song/" + sampleClip, path, path, filepath.Join(dir, "verification.json"), duration, timings}
	if err := writeJSON(value.Review, map[string]bool{"accepted": true}); err != nil {
		return err
	}
	return writeJSON(filepath.Join(dir, "accepted.json"), value)
}

func setupFixture(t *testing.T, text string) (*fixture, *sdk.Orchestrator, engine, providers) {
	t.Helper()
	config := fixtureFile(t, "config.json", []byte(`{
		"bookId":"fixture", "sourceLanguage":"en",
		"narrations":[{"language":"en","persona":"voice-a","reference":"https://suno.com/song/11111111-2222-4333-8444-555555555555"},
		{"language":"es","persona":"voice-b","reference":"https://suno.com/song/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}]
	}`))
	project, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	state, err := newRun(t.TempDir(), fixtureFile(t, "story.txt", []byte(text)), config)
	if err != nil {
		t.Fatal(err)
	}
	img := image.NewRGBA(image.Rect(0, 0, 3, 3))
	img.Set(1, 1, color.RGBA{255, 170, 40, 255})
	var picture bytes.Buffer
	if err := png.Encode(&picture, img); err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, state: state, waiting: make(chan struct{}), reviews: map[string]int{}, authors: map[string]map[string]bool{},
		liveReviewIDs: map[string]bool{}, png: picture.Bytes()}
	team, e, err := newTeam(f, project, "", state.data.Config.MaxConcurrentAgents)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := team.Close(); err != nil {
			t.Error(err)
		}
	})
	return f, team, e, providers{f, (&bridge{project: project}).mix, f.narrate}
}

func TestSpanningNovelAndAnthology(t *testing.T) {
	novel := "FRONT MATTER\nNote\n\nSTORY ONE\n" + strings.Repeat("The waves roll. ", 3750) + "\n\nCHAPTER II\nThe traveler returned.\n\nBACK MATTER\nCredits."
	f, _, editor, _ := setupFixture(t, novel)
	ctx := context.Background()
	doc, err := extract(ctx, filepath.Join(f.state.root, f.state.data.Source.Path))
	if err != nil {
		t.Fatal(err)
	}
	layout, err := planStories(ctx, f.state, editor, doc)
	if err != nil {
		t.Fatal(err)
	}
	if len(layout.Chunks) != 2 || f.seams != 1 || len(layout.Stories) != 1 || len(layout.Stories[0].Sections) != 2 ||
		layout.Stories[0].Source.End <= layout.Chunks[0].End || len(layout.Matter) != 2 {
		t.Fatalf("continuous novel was not preserved across chunks: %+v, seams=%d", layout, f.seams)
	}
	anthology := "FRONT MATTER\nAn editor speaks.\n\nSTORY ONE\nThe bell rang.\n\nSTORY TWO\nThe other cat left.\n\nBACK MATTER\nCredits."
	f, _, editor, _ = setupFixture(t, anthology)
	doc, err = extract(ctx, filepath.Join(f.state.root, f.state.data.Source.Path))
	if err != nil {
		t.Fatal(err)
	}
	layout, err = planStories(ctx, f.state, editor, doc)
	if err != nil {
		t.Fatal(err)
	}
	if len(layout.Stories) != 2 || len(layout.Matter) != 2 || len(layout.Chunks) != 1 {
		t.Fatalf("anthology was not split correctly: %+v", layout)
	}
}

func TestOfflineBundleInterruptedResume(t *testing.T) {
	f, _, editor, media := setupFixture(t, "STORY ONE\nThe bell rang. The cat paused.")
	f.pause = true
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- workflow(ctx, f.state, editor, media, nil) }()
	select {
	case <-f.waiting:
	case err := <-result:
		t.Fatalf("stopped before pending submission: %v", err)
	case <-ctx.Done():
		t.Fatal("fixture never submitted")
	}
	for ctx.Err() == nil {
		f.state.mu.Lock()
		done := f.state.data.Stages["story-001/narration/en/voice-a/timed-tracks"].Status == "complete"
		f.state.mu.Unlock()
		if done {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if ctx.Err() != nil {
		t.Fatal("independent English pair did not finish while Spanish was waiting")
	}
	cancel()
	if err := <-result; err == nil {
		t.Fatal("interrupted workflow succeeded")
	}
	afterFirst := f.narratorCalls
	images := f.images
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	f.state = saved
	if err := workflow(context.Background(), saved, editor, media, nil); err == nil {
		t.Fatal("workflow should wait for a download approval")
	}
	if err := verifyApprovedClips(saved, []string{sampleClip}); err != nil {
		t.Fatal(err)
	}
	if err := workflow(context.Background(), saved, editor, media, []string{sampleClip}); err != nil {
		t.Fatal(err)
	}
	// Independent work must overlap without exceeding its configured limit.
	if f.submissions != 2 || f.narratorCalls != afterFirst+2 || f.images != images || f.reviews["Story One"] != 4 ||
		len(f.authors["Story One"]) != 4 || f.max > saved.data.Config.MaxConcurrentAgents || !f.mixed || f.active != 0 {
		t.Fatalf("wrong resume/gating/concurrency: calls=%d submissions=%d images=%d reviews=%v max=%d mixed=%t active=%d",
			f.narratorCalls, f.submissions, f.images, f.reviews, f.max, f.mixed, f.active)
	}
	if err := workflow(context.Background(), saved, editor, media, nil); err != nil {
		t.Fatal(err)
	}
	if f.narratorCalls != afterFirst+2 {
		t.Fatal("completed narration recontacted the provider")
	}
	if saved.data.Stages["bundle"].SunoReviewPolicy != sunoReviewPolicy {
		t.Fatal("completed Suno bundle did not retain its listening policy")
	}
	var index struct {
		Stories []storyBundle `json:"stories"`
	}
	if err := readJSON(filepath.Join(saved.root, "bundle", "index.json"), &index); err != nil {
		t.Fatal(err)
	}
	if len(index.Stories) != 1 || len(index.Stories[0].Narrations) != 2 {
		t.Fatalf("incomplete bundle %+v", index)
	}
	for _, pair := range index.Stories[0].Narrations {
		var value timeline
		reader := func(path string) string { return filepath.Join(saved.root, "bundle", path) }
		if err := readJSON(reader(pair.Timeline), &value); err != nil {
			t.Fatal(err)
		}
		want := 1800
		if pair.Language == "es" {
			want = 2300
		}
		if value.DurationMs != want || len(value.Sound) != 1 || value.Sound[0].EndMs-value.Sound[0].StartMs != 160 ||
			len(value.Music) != 1 || len(value.Passages) != 1 || value.Music[0].EndMs <= value.Sound[0].EndMs {
			t.Fatalf("bad cue times in %s: %+v", pair.Language, value)
		}
		for _, path := range []string{pair.Music, pair.Sound, pair.Narration} {
			if err := checkAudioDuration(context.Background(), reader(path), want); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.WriteFile(filepath.Join(saved.root, "bundle", index.Stories[0].Illustrations[0]), []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := workflow(context.Background(), saved, editor, media, nil); err != nil {
		t.Fatal(err)
	}
	if f.images != images {
		t.Fatal("image recovery repeated OpenAI generation")
	}
}

func TestRejectedStoryDoesNotBlockLaterStory(t *testing.T) {
	f, _, editor, media := setupFixture(t, "STORY ONE\nThe bell rang. The cat paused.\n\nSTORY TWO\nThe other cat left.")
	f.approvalRound = map[string]int{"Story One": 9, "Story Two": 8}
	if err := workflow(context.Background(), f.state, editor, media, nil); err == nil || !strings.Contains(err.Error(), "8 fix rounds") {
		t.Fatalf("expected final rejected review, got %v", err)
	}
	if f.reviews["Story One"] != 9 || f.reviews["Story Two"] != 9 || len(f.authors["Story Two"]) != 9 || f.submissions != 2 || f.images != 1 {
		t.Fatalf("wrong review or release count: reviews=%v authors=%v Suno=%d images=%d", f.reviews, f.authors, f.submissions, f.images)
	}
	for key := range f.state.data.Stages {
		if strings.HasPrefix(key, "story-001/media") || strings.HasPrefix(key, "story-001/narration") {
			t.Fatalf("rejected story reached %s", key)
		}
	}
	blocked := f.state.data.Stages["story-001/metadata/approval"]
	if blocked.Status != "blocked" || !strings.Contains(blocked.Error, "8 fix rounds") || len(blocked.Findings) != 1 ||
		blocked.Findings[0] != "Section 1 · Check the scene continuity." {
		t.Fatalf("missing final review details: %+v", blocked)
	}
	var index struct {
		Stories    []storyBundle `json:"stories"`
		Incomplete []string      `json:"incompleteStories"`
	}
	if err := readJSON(filepath.Join(f.state.root, "bundle", "index.json"), &index); err != nil {
		t.Fatal(err)
	}
	if len(index.Stories) != 1 || index.Stories[0].ID != "story-002" || len(index.Incomplete) != 1 || index.Incomplete[0] != "story-001" {
		t.Fatalf("bad partial index %+v", index)
	}
}

func TestApprovedMediaRunsDuringLaterReview(t *testing.T) {
	f, _, editor, media := setupFixture(t, "STORY ONE\nThe cat paused.\n\nSTORY TWO\nThe other cat left.")
	f.approvalRound = map[string]int{"Story One": 0, "Story Two": 0}
	mediaStarted, reviewStarted := make(chan struct{}), make(chan struct{})
	var started sync.Once
	narrate := media.narrate
	media.narrate = func(ctx context.Context, request, dir string) error {
		if strings.Contains(dir, "/story-001/") {
			started.Do(func() { close(mediaStarted) })
			select {
			case <-reviewStarted:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return narrate(ctx, request, dir)
	}
	f.edit = func(ctx context.Context, call editorialCall, out any) (any, error) {
		if call.story == "Story Two" && call.role == "reviewer" {
			close(reviewStarted)
			select {
			case <-mediaStarted:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return out, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := workflow(ctx, f.state, editor, media, nil); err != nil {
		t.Fatal(err)
	}
	if f.reviews["Story One"] != 1 || f.reviews["Story Two"] != 1 || f.active != 0 {
		t.Fatalf("wrong early approval or cleanup: reviews=%v active=%d", f.reviews, f.active)
	}
}
