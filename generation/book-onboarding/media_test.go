package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestChromaCutoutKeepsMarginAndCleansOnlyEdgeSpill(t *testing.T) {
	input := image.NewNRGBA(image.Rect(0, 0, 13, 13))
	key := color.NRGBA{R: 255, B: 255, A: 255}
	purple := color.NRGBA{R: 110, G: 50, B: 110, A: 255}
	for y := range 13 {
		for x := range 13 {
			c := key
			if 5 <= x && x <= 7 && 5 <= y && y <= 7 {
				c = purple
			}
			input.SetNRGBA(x, y, c)
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, input); err != nil {
		t.Fatal(err)
	}
	cutout, err := chromaCutout(encoded.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if cutout.Bounds() != image.Rect(2, 2, 11, 11) {
		t.Fatalf("crop needs transparent clearance, got %v", cutout.Bounds())
	}
	if c := color.NRGBAModel.Convert(cutout.At(5, 6)).(color.NRGBA); c.R > c.G || c.B > c.G || c.A == 0 || c.A == 255 {
		t.Fatalf("edge spill was not removed: %+v", c)
	}
	if pixel := cutout.At(6, 6); pixel != purple {
		t.Fatalf("interior color changed: %v", pixel)
	}
	input.SetNRGBA(5, 5, key)
	encoded.Reset()
	if err := png.Encode(&encoded, input); err != nil {
		t.Fatal(err)
	}
	cutout, err = chromaCutout(encoded.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if pixel := cutout.At(6, 6).(color.NRGBA); pixel.R > pixel.G || pixel.B > pixel.G {
		t.Fatalf("diagonal spill beside an interior hole was retained: %+v", pixel)
	}
}

func TestChromaCutoutCleansWideFringeAndPreservesNativeAlpha(t *testing.T) {
	bounds := image.Rect(0, 0, 1024, 1024)
	subject := image.Rect(96, 96, 512, 512)
	purple := color.NRGBA{R: 120, G: 60, B: 110, A: 255}
	salmon := color.NRGBA{R: 253, G: 165, B: 162, A: 255}
	key := color.NRGBA{R: 255, B: 255, A: 255}
	for _, background := range []color.NRGBA{key, {}} {
		input := image.NewNRGBA(bounds)
		draw.Draw(input, bounds, image.NewUniform(background), image.Point{}, draw.Src)
		draw.Draw(input, subject, image.NewUniform(purple), image.Point{}, draw.Src)
		input.SetNRGBA(subject.Min.X+3, 301, salmon)
		var encoded bytes.Buffer
		if err := png.Encode(&encoded, input); err != nil {
			t.Fatal(err)
		}
		cutout, err := chromaCutout(encoded.Bytes())
		if err != nil {
			t.Fatal(err)
		}
		fringe := cutout.At(subject.Min.X+3, 300).(color.NRGBA)
		if background == key && (fringe.B > fringe.G || fringe.A == 0) {
			t.Fatalf("wide keyed fringe remained: %+v", fringe)
		}
		warmEdge := cutout.At(subject.Min.X+3, 301).(color.NRGBA)
		if background == key && (warmEdge.B >= salmon.B || warmEdge.A != salmon.A) {
			t.Fatalf("blended key spill remained: %+v", warmEdge)
		}
		if background != key && (fringe != purple || warmEdge != salmon) {
			t.Fatalf("native alpha edges changed: %+v, %+v", fringe, warmEdge)
		}
		if pixel := cutout.At(subject.Min.X+4, 300); pixel != purple {
			t.Fatalf("interior color changed: %v", pixel)
		}
	}
}

func TestMotionArtworkReviewsComponentsAndResumesInterruptedSubscriptionImage(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat steps forward.")
	work := f.state
	work.data.CodexTransport = "plain-codex"
	work.data.Config.AnimatedScenes = true
	if err := work.update("story/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	ref := work.data.Source
	ref.Path = "approved.png"
	ref.SHA256 = digest(f.png)
	if err := os.WriteFile(filepath.Join(work.root, ref.Path), f.png, 0600); err != nil {
		t.Fatal(err)
	}
	brief := "A background for the moving cat, with the cat removed."
	input, err := json.Marshal([]any{work.data.CodexTransport, work.data.Config.ImageModel, brief, []artifact{ref}})
	if err != nil {
		t.Fatal(err)
	}
	journal := filepath.Join(work.root, "provider", "story/media/section-0001/motion/cat/background/candidate-1", digest(input), "receipt.json")
	if err := writeJSON(journal, imageReceipt{}); err != nil {
		t.Fatal(err)
	}
	var reviewPrompts []string
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		reviewPrompts = append(reviewPrompts, call.imageReviewPrompt)
		return out, nil
	}
	ctx := context.Background()
	if _, err := makeMotionImage(ctx, work, editor, media, "story", 0, "cat", "background", brief, ref, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := makeMotionImage(ctx, work, editor, media, "story", 0, "cat", "cat", "The isolated cat", ref, 96); err != nil {
		t.Fatal(err)
	}
	if len(reviewPrompts) != 2 || !strings.Contains(reviewPrompts[0], "doubled subjects") ||
		!strings.Contains(reviewPrompts[1], "visible key spill") {
		t.Fatalf("component review prompts: %v", reviewPrompts)
	}
	if _, err := makeMotionImage(ctx, work, editor, media, "story", 0, "cat", "background", brief, ref, 0); err != nil || f.images != 2 {
		t.Fatalf("resumed approved imagery: %v, image requests %d", err, f.images)
	}
}

type retryMedia struct {
	*fixture
	prompts    []string
	imageRefs  [][]string
	cueDigests []string
}

func (p *retryMedia) Image(ctx context.Context, model, prompt string, refs []string) ([]byte, string, error) {
	p.prompts = append(p.prompts, prompt)
	p.imageRefs = append(p.imageRefs, slices.Clone(refs))
	return p.fixture.Image(ctx, model, prompt, refs)
}

func (p *retryMedia) Listen(ctx context.Context, model, brief string, samples []audioSample) (verdict, string, error) {
	review, id, err := p.fixture.Listen(ctx, model, brief, samples)
	if err != nil {
		return review, id, err
	}
	digest, err := fileHash(samples[0].Path)
	if err != nil {
		return verdict{}, id, err
	}
	p.cueDigests = append(p.cueDigests, digest)
	if len(p.cueDigests) <= 2 {
		return verdict{false, []string{fmt.Sprintf("Cue finding %d.", len(p.cueDigests))}}, id, nil
	}
	return review, id, nil
}

func TestResumeRejectedIllustrations(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat paused.")
	provider := &retryMedia{fixture: f}
	media.media = provider
	story := storyPlan{ID: "story-001", Title: "The cat"}
	if err := f.state.update(story.ID+"/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	reviews := 0
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.role != "image-reviewer" {
			return out, nil
		}
		reviews++
		if reviews <= 2 {
			return verdict{false, []string{fmt.Sprintf("Image finding %d.", reviews)}}, nil
		}
		return out, nil
	}
	image := illustration{"cat", "The cat pauses.", false}
	section := sectionMetadata{Continuity: "The cat has amber fur."}
	if _, err := makeIllustration(context.Background(), f.state, editor, media, story, 0, section, image); err == nil || reviews != 2 {
		t.Fatalf("first run error = %v, reviews = %d", err, reviews)
	}
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	f.state = saved
	path, err := makeIllustration(context.Background(), saved, editor, media, story, 0, section, image)
	if err != nil {
		t.Fatal(err)
	}
	if reviews != 3 || len(provider.prompts) != 3 || !strings.Contains(provider.prompts[2], "Image finding 2.") {
		t.Fatalf("reviews = %d, prompts = %v", reviews, provider.prompts)
	}
	if _, err := os.Stat(filepath.Join(saved.root, path)); err != nil {
		t.Fatal(err)
	}
}

func TestMotionRetryEditsLastRejectedCandidate(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat steps forward.")
	work := f.state
	provider := &retryMedia{fixture: f}
	media.media = provider
	if err := work.update("story/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	ref := artifact{"approved.png", digest(f.png)}
	if err := os.WriteFile(filepath.Join(work.root, ref.Path), f.png, 0600); err != nil {
		t.Fatal(err)
	}
	const prompt = "Remove the cat and fill the gap."
	reviews := 0
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.role == "image-reviewer" {
			if call.imageBrief != prompt {
				return nil, fmt.Errorf("motion review needs the original asset brief, got %q", call.imageBrief)
			}
			reviews++
			if reviews <= 2 {
				return verdict{false, []string{fmt.Sprintf("Repair the gap %d.", reviews)}}, nil
			}
		}
		return out, nil
	}
	ctx := context.Background()
	var rejected *motionArtworkRejected
	if _, err := makeMotionImage(ctx, work, editor, media, "story", 0, "cat", "background", prompt, ref, 0); !errors.As(err, &rejected) {
		t.Fatalf("expected actionable review rejection, got %v", err)
	}
	if _, err := makeMotionImage(ctx, work, editor, media, "story", 0, "cat", "background", prompt, ref, 0); err != nil {
		t.Fatal(err)
	}
	if len(provider.prompts) != 3 || reviews != 3 || !strings.Contains(provider.prompts[2], "Repair the gap 2.") {
		t.Fatalf("expected resume to edit from the last review: prompts=%v reviews=%d", provider.prompts, reviews)
	}
	lastRefs := provider.imageRefs[2]
	if len(lastRefs) != 2 || !strings.Contains(lastRefs[0], "/candidate-2/") || lastRefs[1] != filepath.Join(work.root, ref.Path) {
		t.Fatalf("last candidate must be the edit target, followed by the approved still: %v", lastRefs)
	}
}

func TestAnimatedIllustrationRendersAnIndependentlyReviewedStill(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat paused.")
	f.state.data.Config.AnimatedScenes = true
	provider := &retryMedia{fixture: f}
	media.media = provider
	story := storyPlan{ID: "story-001", Title: "The cat"}
	if err := f.state.update(story.ID+"/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	var reviewed string
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.role == "image-reviewer" {
			reviewed = call.stillPrompt
		}
		return out, nil
	}
	image := illustration{"cat", "The cat pauses in golden light. Split the moving head and tail into layers.", false}
	section := sectionMetadata{Continuity: "The cat has amber fur."}
	if _, err := makeIllustration(context.Background(), f.state, editor, media, story, 0, section, image); err != nil {
		t.Fatal(err)
	}
	if reviewed != "Draw the cat in golden light." || len(provider.prompts) != 1 ||
		!strings.Contains(provider.prompts[0], "single scene") || !strings.Contains(provider.prompts[0], reviewed) {
		t.Fatalf("prompt = %q, reviewed still = %q", provider.prompts, reviewed)
	}
}

func TestRecurringIllustrationUsesAnApprovedSceneReference(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat paused.")
	f.state.data.Config.AnimatedScenes = true
	provider := &retryMedia{fixture: f}
	media.media = provider
	story := storyPlan{ID: "story-001", Title: "The cat"}
	if err := f.state.update(story.ID+"/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	section := sectionMetadata{Continuity: "The cat has amber fur."}
	first := illustration{"cottage", "The cat sits inside the cottage.", true}
	second := illustration{"cottage", "The cat waits by the cottage hearth.", true}
	var reviewRefs []int
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.role == "image-reviewer" {
			reviewRefs = append(reviewRefs, call.imageReferences)
		}
		return out, nil
	}
	path, err := makeIllustration(ctx, f.state, editor, media, story, 2, section, first)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := makeIllustration(ctx, f.state, editor, media, story, 1, section, second); err != nil {
		t.Fatal(err)
	}
	if len(provider.prompts) != 2 || len(provider.imageRefs[0]) != 0 ||
		!slices.Equal(provider.imageRefs[1], []string{filepath.Join(f.state.root, path)}) ||
		!strings.Contains(provider.prompts[1], "recurring scene in another section") || !slices.Equal(reviewRefs, []int{0, 1}) {
		t.Fatalf("render references = %v, review reference counts = %v", provider.imageRefs, reviewRefs)
	}
	if _, err := makeIllustration(ctx, f.state, editor, media, story, 2, section, first); err != nil || len(provider.prompts) != 2 {
		t.Fatalf("an added reference invalidated the approved earlier illustration: %v", err)
	}
}

func TestResumeRejectedSoundCues(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The bell rang.")
	provider := &retryMedia{fixture: f}
	media.media = provider
	story := storyPlan{ID: "story-001", Title: "The bell"}
	if err := f.state.update(story.ID+"/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	var feedback []string
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.role != "sound" {
			return out, nil
		}
		feedback = append(feedback, strings.Join(call.findings, " "))
		recipe := out.(soundRecipe)
		recipe.Layers[0].Hz += 100 * float64(len(feedback))
		return recipe, nil
	}
	effect := cue{ID: "bell", Kind: "sound", Brief: "A short bell rings.", Mode: "one-shot"}
	path, _, err := makeCueAsset(context.Background(), f.state, editor, media, story, 0, effect)
	if err == nil || len(provider.cueDigests) != 2 {
		t.Fatalf("first run error = %v, reviews = %d", err, len(provider.cueDigests))
	}
	if _, err := os.Stat(filepath.Join(f.state.root, path)); !os.IsNotExist(err) {
		t.Fatalf("a rejected cue reached the bundle: %v", err)
	}
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	f.state = saved
	path, duration, err := makeCueAsset(context.Background(), saved, editor, media, story, 0, effect)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := fileHash(filepath.Join(saved.root, path))
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(feedback, []string{"", "Cue finding 1.", "Cue finding 2."}) || len(provider.cueDigests) != 3 ||
		provider.cueDigests[0] == provider.cueDigests[1] || provider.cueDigests[1] == digest ||
		digest != provider.cueDigests[2] || duration != 160 {
		t.Fatalf("feedback = %v, rendered candidates = %v, accepted digest = %s, duration = %d", feedback, provider.cueDigests, digest, duration)
	}
}

func TestPriorSpeechUsesTheVerifiedEndOfThePreviousPassage(t *testing.T) {
	f, _, _, _ := setupFixture(t, "The cat paused.")
	const script = "Se miraron. Luego estallaron en"
	const audio = "previous.wav"
	if err := os.WriteFile(filepath.Join(f.state.root, audio), []byte("recording"), 0600); err != nil {
		t.Fatal(err)
	}
	previous := take{Audio: audio, Timings: []speechTiming{
		{span{0, 1}, 100, 125},
		{span{strings.Index(script, "Luego"), strings.Index(script, "Luego") + 1}, 920, 950},
	}}
	result, err := priorSpeech(f.state, script, previous)
	if err != nil || result == nil || result.Script != "Luego estallaron en" || result.StartMs != 780 ||
		result.Audio != filepath.Join(f.state.root, audio) || result.SHA256 != digest([]byte("recording")) {
		t.Fatalf("spoken context = %+v, error = %v", result, err)
	}
}

func TestResumeNarrationRetainsPassagesAfterRejection(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat paused. The bell rang.")
	story := storyPlan{ID: "story-001", Title: "The cat"}
	if err := f.state.update(story.ID+"/metadata/approval", stage{Status: "complete"}); err != nil {
		t.Fatal(err)
	}
	metadata := approvedMetadata{Story: story, Sections: []sectionMetadata{{}}}
	source := []sectionSource{{Passages: []string{"The cat paused.", "The bell rang."}}}
	pair := f.state.data.Config.Narrations[0]
	ctx := context.Background()
	narrate := media.narrate
	var calls []string
	media.narrate = func(ctx context.Context, request, directory string) error {
		var input struct{ Passage string }
		if err := readJSON(request, &input); err != nil {
			return err
		}
		calls = append(calls, input.Passage)
		if len(calls) == 1 {
			return fmt.Errorf("verification rejected take")
		}
		return narrate(ctx, request, directory)
	}
	const first = "section-0001-passage-001"
	const second = "section-0001-passage-002"
	key := story.ID + "/narration/" + pair.key()
	if _, err := createNarration(ctx, f.state, editor, media, source, metadata, pair, nil); err == nil ||
		!strings.Contains(err.Error(), first) || !slices.Equal(calls, []string{first, second}) {
		t.Fatalf("first run error = %v, calls = %v", err, calls)
	}
	if f.state.data.Stages[key+"/"+second].Status != "complete" || f.state.data.Stages[key+"/assembled"].Status != "" {
		t.Fatal("verified later passage should be retained without assembling an incomplete track")
	}
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	f.state = saved
	result, err := createNarration(ctx, saved, editor, media, source, metadata, pair, nil)
	if err != nil || !slices.Equal(calls, []string{first, second, first}) {
		t.Fatalf("resume error = %v, calls = %v", err, calls)
	}
	takes := result.Passages[0]
	if len(takes) != 2 || !strings.Contains(takes[0].Audio, first) || !strings.Contains(takes[1].Audio, second) {
		t.Fatalf("assembled passages out of order: %v", takes)
	}
}

func TestNarrationStopsAfterSunoListeningQuota(t *testing.T) {
	f, _, editor, media := setupFixture(t, "The cat paused. The bell rang.")
	story := storyPlan{ID: "story-001", Title: "The cat"}
	metadata := approvedMetadata{Story: story, Sections: []sectionMetadata{{}}}
	source := []sectionSource{{Passages: []string{"The cat paused.", "The bell rang."}}}
	bin := t.TempDir()
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := os.WriteFile(filepath.Join(bin, "node"), []byte("#!/bin/sh\necho 'audio-listen: quota_exceeded' >&2\nexit 75\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	b := &bridge{project: bin, sunoSlot: make(chan struct{}, 1)}
	calls := 0
	media.narrate = func(ctx context.Context, request, _ string) error {
		calls++
		return b.call(ctx, "narrate", request)
	}
	pair := f.state.data.Config.Narrations[0]
	_, err := createNarration(context.Background(), f.state, editor, media, source, metadata, pair, nil)
	if !errors.Is(err, errSunoListeningQuota) || calls != 1 {
		t.Fatalf("narration error = %v, bridge calls = %d", err, calls)
	}
	if err := os.Remove(filepath.Join(bin, "node")); err != nil {
		t.Fatal(err)
	}
	if err := b.call(context.Background(), "narrate", ""); err != errSunoListeningQuota {
		t.Fatalf("another narration started after the quota response: %v", err)
	}
}

func TestConcurrentSunoNarrationWaitsForTheQuotaResult(t *testing.T) {
	bin := t.TempDir()
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("NARRIVOY_TEST_BRIDGE_DIR", bin)
	script := `#!/bin/sh
if [ "$5" != first ]; then
 touch "$NARRIVOY_TEST_BRIDGE_DIR/started-later"
 exit 0
fi
touch "$NARRIVOY_TEST_BRIDGE_DIR/started-first"
while [ ! -e "$NARRIVOY_TEST_BRIDGE_DIR/release" ]; do sleep 0.01; done
echo 'audio-listen: quota_exceeded' >&2
exit 75
`
	if err := os.WriteFile(filepath.Join(bin, "node"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	b := &bridge{project: bin, sunoSlot: make(chan struct{}, 1)}
	first, later := make(chan error, 1), make(chan error, 1)
	go func() { first <- b.call(ctx, "narrate", "first") }()
	for {
		if _, err := os.Stat(filepath.Join(bin, "started-first")); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("first bridge did not start")
		case <-time.After(10 * time.Millisecond):
		}
	}
	go func() { later <- b.call(ctx, "narrate", "later") }()
	select {
	case err := <-later:
		t.Fatalf("later bridge finished while the first was still waiting: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	if err := os.WriteFile(filepath.Join(bin, "release"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if firstErr, laterErr := <-first, <-later; !errors.Is(firstErr, errSunoListeningQuota) || laterErr != errSunoListeningQuota {
		t.Fatalf("first and later errors = %v, %v", firstErr, laterErr)
	}
	if _, err := os.Stat(filepath.Join(bin, "started-later")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("later narration reached the subprocess: %v", err)
	}
}
