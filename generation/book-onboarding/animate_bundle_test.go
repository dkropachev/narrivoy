package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMotionBundleRetainsVerifiedAudioAndUsesEachTakeClock(t *testing.T) {
	root := t.TempDir()
	source := filepath.Join(root, "bundle")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.Mkdir(source, 0700))
	story := storyBundle{ID: "story", Source: "source.txt", Metadata: "plan.json",
		Illustrations: []string{"still.png"}, Narrations: []pairBundle{
			{Language: "en", Narration: "en.wav", Sound: "en-sound.wav", Music: "en-music.wav", Timeline: "en.json"},
			{Language: "es", Narration: "es.wav", Sound: "es-sound.wav", Music: "es-music.wav", Timeline: "es.json"},
		}}
	index := verifiedBundle{Source: "source.txt", SourceMap: "source-map.json", Stories: []storyBundle{story}, DeferredAnimation: true}
	run := &runState{root: root, data: manifest{Stages: map[string]stage{}}}
	record := stage{Status: "complete"}
	for _, path := range index.paths() {
		must(os.WriteFile(filepath.Join(source, path), []byte(path), 0600))
		f, err := run.artifact(filepath.Join("bundle", path))
		must(err)
		record.Artifacts = append(record.Artifacts, f)
	}
	must(writeJSON(filepath.Join(source, "index.json"), index))
	receipt, err := run.artifact("bundle/index.json")
	must(err)
	record.Output = &receipt
	run.data.Config.Narrations = []narrationPair{{Language: "en", Persona: "native"}}
	must(run.update("bundle", record))
	if err := animateBundle(context.Background(), root, run, receipt.SHA256, "", true); err == nil || !strings.Contains(err.Error(), "resume onboarding to verify the Suno narration") {
		t.Fatalf("animation with unchecked Suno audio: %v", err)
	}
	record.SunoReviewPolicy = sunoReviewPolicy
	must(run.update("bundle", record))
	if err := animateBundle(context.Background(), root, run, receipt.SHA256, "", true); err == nil || !strings.Contains(err.Error(), "approve the text and illustrations") {
		t.Fatalf("animation without studio approval: %v", err)
	}
	if err := animateBundle(context.Background(), root, run, receipt.SHA256, "still.png", true); err == nil || !strings.Contains(err.Error(), "approve this illustration") {
		t.Fatalf("single-picture animation without approval: %v", err)
	}

	stageDir := filepath.Join(root, "work")
	work := &runState{root: stageDir}
	index, fields, err := seedMotionBundle(run, work, source, receipt.SHA256)
	must(err)
	en, es := anchor{Passage: 1, Phrase: "door"}, anchor{Passage: 1, Phrase: "puerta"}
	ranges := []languageAnchors{{Language: "en", Start: en, End: en}, {Language: "es", Start: es, End: es}}
	shot := animatedShot{ID: "open", IllustrationID: "door", Anchors: ranges, UseStillAsBackground: true,
		Layers: []movingLayer{{ID: "door", Width: .25, Height: .5, From: layerPose{Scale: 1, Opacity: 1},
			To: layerPose{Scale: 1, Opacity: 1, Turn: 80}, Motion: ranges}}}
	for i, n := range index.Stories[0].Narrations {
		phrase := ranges[i].Start.Phrase
		start := 400 + 200*i
		times := timeline{DurationMs: 2000, Passages: []passageTiming{
			{Section: 1, Passage: 1, StartMs: 100, EndMs: 1900, Script: phrase, Timings: []speechTiming{
				{span: span{Start: 0, End: len(phrase)}, StartMs: start, EndMs: start + 300},
			}},
		}}
		resolved, err := resolveAnimation(verifiedTake{lang: n.Language, data: times}, story.ID, 0, []animatedShot{shot})
		must(err)
		if len(resolved) != 1 || resolved[0].Background != resolved[0].Illustration ||
			len(resolved[0].Layers) != 1 || resolved[0].Layers[0].StartMs != 100+start {
			t.Fatalf("wrong %s cue: %+v", n.Language, resolved)
		}
		times.Animation = resolved
		must(writeJSON(filepath.Join(stageDir, "bundle", n.Timeline), times))
	}
	revisions := filepath.Join(root, "bundle-revisions")
	must(activateMotionBundle(context.Background(), run, work, index, fields, revisions, receipt.SHA256))
	destination := filepath.Join(revisions, run.data.BundleRevision)
	var active verifiedBundle
	must(readJSON(filepath.Join(destination, "index.json"), &active))
	if active.DeferredAnimation {
		t.Fatal("activated bundle is still marked deferred")
	}
	prior, err := os.ReadFile(filepath.Join(revisions, "prior-"+receipt.SHA256+".json"))
	must(err)
	var before manifest
	must(json.Unmarshal(prior, &before))
	if before.BundleRevision != "" || before.Stages["bundle"].Output.SHA256 != receipt.SHA256 {
		t.Fatalf("incorrect archived bundle: %+v", before)
	}
	for _, take := range story.Narrations {
		for _, asset := range []string{take.Narration, take.Sound, take.Music} {
			if current, err := os.ReadFile(filepath.Join(destination, asset)); err != nil || string(current) != asset {
				t.Fatalf("verified audio changed: %q %v", current, err)
			}
		}
		if original, err := os.ReadFile(filepath.Join(source, take.Timeline)); err != nil || string(original) != take.Timeline {
			t.Fatalf("previous timeline changed: %q %v", original, err)
		}
	}
}

func TestSinglePictureAnimationLeavesOtherShotsAndTimelinesAlone(t *testing.T) {
	work := &runState{root: t.TempDir()}
	bundle := filepath.Join(work.root, "bundle")
	if err := os.Mkdir(bundle, 0700); err != nil {
		t.Fatal(err)
	}
	story := storyBundle{ID: "story", Metadata: "story.json", Narrations: []pairBundle{{Language: "en", Timeline: "en.json"}}}
	plan := []byte(`{"sections":[{"animation":[{"id":"later","illustrationId":"other"}]}]}`)
	times := []byte(`{"durationMs":1000,"passages":[{"section":1,"passage":1,"script":"door","timings":[{"start":0,"end":4,"startMs":0,"endMs":500}]}]}`)
	for path, data := range map[string][]byte{story.Metadata: plan, "en.json": times} {
		if err := os.WriteFile(filepath.Join(bundle, path), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	picture := bundlePath(illustrationPath(story.ID, 0, "door"))
	if err := animateStory(context.Background(), work, engine{}, providers{}, &story, true, picture); err != nil {
		t.Fatalf("the unselected shot was processed: %v", err)
	}
	for path, original := range map[string][]byte{story.Metadata: plan, "en.json": times} {
		got, err := os.ReadFile(filepath.Join(bundle, path))
		if err != nil || string(got) != string(original) {
			t.Fatalf("partial animation changed %s: %q %v", path, got, err)
		}
	}
}

func TestSavedMotionRepairReusesValidatedMotion(t *testing.T) {
	work := &runState{root: t.TempDir(), data: manifest{Stages: map[string]stage{}}}
	phrase := anchor{Passage: 1, Phrase: "open"}
	ranges := []languageAnchors{{Language: "en", Start: phrase, End: phrase}}
	shot := animatedShot{ID: "door", Anchors: ranges}
	scripts := map[string][]string{"en": {"open"}}
	key := motionPlanKey("story", 0, shot.ID) + "/repair"
	layer := movingLayer{
		ID: "handle", Brief: "The handle turns.", Width: .1, Height: .1, Motion: ranges,
		From: layerPose{Scale: 1, Opacity: 1}, To: layerPose{Scale: 1, Opacity: 1, Turn: 20},
	}
	_, err := checkpoint(context.Background(), work, key, shot, func() (stepResult[motionPlan], error) {
		return stepResult[motionPlan]{Value: motionPlan{UseStillAsBackground: true, Layers: []movingLayer{layer}}}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	plan, err := savedMotionRepair(work, "story", 0, shot, scripts)
	if err != nil || plan == nil || !plan.UseStillAsBackground || plan.Layers[0].ID != "handle" {
		t.Fatalf("did not reuse the repaired motion: %+v, %v", plan, err)
	}
	plan, err = savedMotionRepair(work, "story", 0, shot, map[string][]string{"en": {"close"}})
	if err != nil || plan != nil {
		t.Fatalf("reused a repair with invalid narration anchors: %+v, %v", plan, err)
	}
}
