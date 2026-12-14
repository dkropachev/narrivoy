package main

import (
	"path/filepath"
	"testing"
)

func TestLegacySubscriptionPresetSurvivesResume(t *testing.T) {
	root := t.TempDir()
	pair := narrationPair{Language: "en", Persona: "codex-subscription"}
	original := manifest{RunID: "book-1", Version: 1, Stages: map[string]stage{},
		Config: configuration{SourceLanguage: "en", Narrations: []narrationPair{pair}, MaxConcurrentAgents: 2}}
	path := filepath.Join(root, "manifest.json")
	if err := writeJSON(path, original); err != nil {
		t.Fatal(err)
	}
	run, err := loadRun(root)
	if err != nil {
		t.Fatal(err)
	}
	if run.data.Config.NarrationProvider != "codex" || !run.data.Config.AnimatedScenes || run.data.Config.Narrations[0] != pair {
		t.Fatalf("legacy settings not restored: %+v", run.data.Config)
	}
	original.Config.NarrationProvider = "codex"
	if err := writeJSON(path, original); err != nil {
		t.Fatal(err)
	}
	run, err = loadRun(root)
	if err != nil {
		t.Fatal(err)
	}
	if run.data.Config.AnimatedScenes {
		t.Fatal("explicit Codex audio-only run gained animation")
	}
}

func TestAnimatedShotUsesVerifiedTakeTiming(t *testing.T) {
	text := []string{"The cat left."}
	a := anchor{Passage: 1, Phrase: "cat left"}
	shot := animatedShot{ID: "exit", IllustrationID: "cat", Action: "The cat leaves", Evidence: a,
		Anchors: []languageAnchors{{Language: "en", Start: a, End: a}}}
	config := configuration{SourceLanguage: "en", Narrations: []narrationPair{{Language: "en"}}}
	validate := func(shots []animatedShot) error {
		return validateAnimation(config, sectionSource{Passages: text}, shots, map[string]bool{"cat": true}, map[string][]string{"en": text})
	}
	if err := validate([]animatedShot{shot}); err != nil {
		t.Fatal(err)
	}
	duplicate := shot
	duplicate.ID = "second-exit"
	if err := validate([]animatedShot{shot, duplicate}); err == nil {
		t.Fatal("accepted overlapping animation")
	}
	result := timeline{DurationMs: 2800}
	takes := []take{{ClipID: "verified-take", Timings: []speechTiming{{span{4, 7}, 100, 380}, {span{8, 12}, 400, 610}}}}
	if err := appendShotTimings(&result, "story-001", 0, []animatedShot{shot}, text, []int{1200}, takes, "en"); err != nil {
		t.Fatal(err)
	}
	if len(result.Animation) != 1 || result.Animation[0].ClipID != takes[0].ClipID || result.Animation[0].StartMs != 1300 || result.Animation[0].EndMs != 1810 {
		t.Fatalf("unexpected shot timing: %+v", result.Animation)
	}
}
