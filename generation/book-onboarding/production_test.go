package main

import (
	"strings"
	"testing"
)

func TestScenesChangeInsideUnsplitPassages(t *testing.T) {
	config := configuration{SourceLanguage: "en", Narrations: []narrationPair{{Language: "en"}, {Language: "es"}}}
	source := []sectionSource{{Passages: []string{"Quiet now. Open the door."}}}
	first := []languageAnchors{{"en", anchor{1, "Quiet", 0}, anchor{1, "now", 0}},
		{"es", anchor{1, "Silencio", 0}, anchor{1, "Silencio", 0}}}
	second := []languageAnchors{{"en", anchor{1, "Open", 0}, anchor{1, "door", 0}},
		{"es", anchor{1, "Abre", 0}, anchor{1, "puerta", 0}}}
	plan := sectionMetadata{Editions: []edition{{"es", []string{"Silencio. Abre la puerta."}}},
		ProductionScenes: []productionScene{
			{ID: "quiet", Ranges: first, Voice: performance{"hushed", "slow", "one beat", "quiet"},
				Silence: true, IllustrationID: "before", Composition: "Door ajar", Continuity: "Same hinge"},
			{ID: "open", Ranges: second, Voice: performance{"curious", "steady", "breathe", "rise"},
				IllustrationID: "after", Composition: "Door open", Continuity: "Same hinge"},
		}}
	all := scripts(config, source[0], plan)
	images := map[string]bool{"before": true, "after": true}
	if err := validateProductionPlan(plan, all, images); err != nil {
		t.Fatal(err)
	}
	metadata := approvedMetadata{Story: storyPlan{ID: "story-001"}, Sections: []sectionMetadata{plan}}
	for i, pair := range config.Narrations {
		// Speakers spend different amounts of time on the first line.
		open := 400 + i*350
		script := all[pair.Language][0]
		word := strings.Index(script, second[i].Start.Phrase)
		timings := []speechTiming{{span{0, word - 1}, 50, open - 80}, {span{word, len(script)}, open, 1300}}
		result, err := buildTimeline(config, source, metadata,
			narrationResult{Pair: pair, DurationMs: 1400, Passages: [][]take{{{DurationMs: 1400, Timings: timings}}}}, nil)
		if err != nil || len(result.Passages) != 1 || result.Passages[0].Script != script ||
			len(result.Scenes) != 2 || result.Scenes[1].StartMs != open {
			t.Fatalf("%s changed passage layout or missed scene cue: %+v (%v)", pair.Language, result, err)
		}
		notes := passageDirection(plan, pair, 1)
		if !strings.Contains(notes, second[i].Start.Phrase) || !strings.Contains(notes, "hushed") || !strings.Contains(notes, "curious") {
			t.Fatalf("incomplete passage delivery notes: %s", notes)
		}
	}
	plan.Cues = []cue{{ID: "noise", Kind: "sound", Mode: "loop", Anchors: first}}
	if err := validateProductionPlan(plan, all, images); err == nil || !strings.Contains(err.Error(), "deliberate silence") {
		t.Fatalf("accepted cue over deliberate silence: %v", err)
	}
	plan.Cues = nil
	plan.ProductionScenes[1].Score = &scoreBrief{"light", []string{"piano"}, 74, "D F A"}
	if err := validateProductionPlan(plan, all, images); err == nil || !strings.Contains(err.Error(), "no planned music") {
		t.Fatalf("accepted missing music: %v", err)
	}
}

func TestInitialTimelineContainsOnlyStillArtwork(t *testing.T) {
	pair := narrationPair{Language: "en"}
	config := configuration{SourceLanguage: "en", Narrations: []narrationPair{pair}, AnimatedScenes: true}
	const script = "Open the door."
	source := []sectionSource{{Passages: []string{script}}}
	ranges := []languageAnchors{{Language: "en", Start: anchor{Passage: 1, Phrase: "Open"}, End: anchor{Passage: 1, Phrase: "door"}}}
	shot := animatedShot{ID: "open", IllustrationID: "before", StillAfter: "after", Anchors: ranges,
		Layers: []movingLayer{{ID: "door", Motion: ranges}}}
	metadata := approvedMetadata{Story: storyPlan{ID: "story"}, Sections: []sectionMetadata{{Animation: []animatedShot{shot}}}}
	narration := narrationResult{Pair: pair, DurationMs: 1000,
		Passages: [][]take{{{DurationMs: 1000, Timings: []speechTiming{{span{0, len(script)}, 50, 950}}}}}}
	initial, err := buildTimeline(config, source, metadata, narration, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(initial.Animation) != 1 {
		t.Fatalf("missing timed still: %+v", initial.Animation)
	}
	still := initial.Animation[0]
	if still.Illustration != bundlePath(illustrationPath("story", 0, "before")) ||
		still.StartMs != 50 || still.EndMs != 950 || len(still.Layers) != 0 || still.Background != "" || still.StillAfter != "" {
		t.Fatalf("initial timeline includes motion artwork or changed the still cue: %+v", still)
	}
	if len(metadata.Sections[0].Animation[0].Layers) != 1 {
		t.Fatal("building the initial timeline discarded the saved motion plan")
	}
}
