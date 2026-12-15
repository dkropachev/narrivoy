package main

import (
	"fmt"
	"strings"
)

type performance struct {
	Tone     string `json:"tone"`
	Pace     string `json:"pace"`
	Pauses   string `json:"pauses"`
	Dialogue string `json:"dialogue"`
}

type scoreBrief struct {
	Mood            string   `json:"mood"`
	Instrumentation []string `json:"instrumentation"`
	TempoBPM        int      `json:"tempoBpm"`
	Motif           string   `json:"motif"`
}

type productionScene struct {
	ID             string            `json:"id"`
	Ranges         []languageAnchors `json:"ranges"`
	Voice          performance       `json:"voice"`
	Score          *scoreBrief       `json:"score"`
	Silence        bool              `json:"silence"`
	IllustrationID string            `json:"illustrationId"`
	Composition    string            `json:"composition"`
	Continuity     string            `json:"continuity"`
}

type performanceCue struct {
	ID      string            `json:"id"`
	Notes   string            `json:"notes"`
	Anchors []languageAnchors `json:"anchors"`
}

const productionPrompt = `Provide productionScenes in manuscript order with stable semantic IDs and exact start and end phrases in the original and all approved translations. Keep each original recording passage intact even if the scene changes mid-passage. Give tone, pace, pauses and dialogue emphasis, a composition and continuity directions, and an illustration ID. Mark deliberate silence where all added audio must stop. Supply a score brief only for selected scenes, with mood, instruments, tempo in BPM and a recurring motif described by its pitches or rhythm. Reuse appropriate previousMotifs verbatim for related scenes. Each scored scene needs a music loop with its sceneId, timed entrance and fade-out anchors inside that scene, and fadeInMs and fadeOutMs. Use gainDb -9 for effects and -16 for music as targets relative to local speech. Set fadeInMs short on impacts. Use performanceCues with the exact start phrase and an empty end anchor for voice changes within a scene. Quote neither stage directions nor extra speech in translated scripts.`

func checkAnchoredRanges(all map[string][]string, anchors []languageAnchors, point bool, check func(languageAnchors, span, span) error) error {
	seen := map[string]bool{}
	for _, a := range anchors {
		passages, ok := all[a.Language]
		if !ok || seen[a.Language] {
			return fmt.Errorf("unexpected or duplicate %s anchors", a.Language)
		}
		seen[a.Language] = true
		start, err := locateAnchor(passages, a.Start)
		if err != nil {
			return fmt.Errorf("%s start: %w", a.Language, err)
		}
		if point {
			if !isEmptyAnchor(a.End) {
				return fmt.Errorf("%s point cue must use an empty end anchor", a.Language)
			}
			continue
		}
		end, err := locateAnchor(passages, a.End)
		if err != nil {
			return fmt.Errorf("%s end: %w", a.Language, err)
		}
		if a.End.Passage < a.Start.Passage || a.End.Passage == a.Start.Passage && end.End <= start.Start {
			return fmt.Errorf("%s range ends before it starts", a.Language)
		}
		if check != nil {
			if err := check(a, start, end); err != nil {
				return err
			}
		}
	}
	if len(seen) != len(all) {
		return fmt.Errorf("missing anchors for an approved edition")
	}
	return nil
}

type textPosition struct{ passage, offset int }

func (p textPosition) before(q textPosition) bool {
	return p.passage < q.passage || p.passage == q.passage && p.offset < q.offset
}

func validateProductionPlan(section sectionMetadata, all map[string][]string, illustrations map[string]bool) error {
	// Retained metadata predates structured scene plans.
	if len(section.ProductionScenes) == 0 {
		if len(section.PerformanceCues) != 0 {
			return fmt.Errorf("performance cues require a scene plan")
		}
		return nil
	}
	type sceneRange struct{ start, end textPosition }
	ranges := map[string]map[string]sceneRange{}
	previous := map[string]textPosition{}
	scored := map[string]bool{}
	silent := map[string]bool{}
	for _, scene := range section.ProductionScenes {
		if !slug.MatchString(scene.ID) || ranges[scene.ID] != nil || !illustrations[scene.IllustrationID] {
			return fmt.Errorf("scenes need distinct IDs and an approved illustration")
		}
		for _, value := range []string{scene.Voice.Tone, scene.Voice.Pace, scene.Voice.Pauses, scene.Voice.Dialogue, scene.Composition, scene.Continuity} {
			if strings.TrimSpace(value) == "" {
				return fmt.Errorf("scene %s is missing performance, composition or continuity directions", scene.ID)
			}
		}
		if score := scene.Score; score != nil {
			if scene.Silence || strings.TrimSpace(score.Mood) == "" || strings.TrimSpace(score.Motif) == "" ||
				len(score.Instrumentation) == 0 || score.TempoBPM < 30 || score.TempoBPM > 240 {
				return fmt.Errorf("scene %s has an invalid score brief", scene.ID)
			}
			scored[scene.ID] = false
		}
		ranges[scene.ID] = map[string]sceneRange{}
		silent[scene.ID] = scene.Silence
		err := checkAnchoredRanges(all, scene.Ranges, false, func(a languageAnchors, start, end span) error {
			first := textPosition{a.Start.Passage, start.Start}
			last := textPosition{a.End.Passage, end.End}
			if first.before(previous[a.Language]) {
				return fmt.Errorf("%s scenes overlap or are out of order", a.Language)
			}
			ranges[scene.ID][a.Language] = sceneRange{first, last}
			previous[a.Language] = last
			return nil
		})
		if err != nil {
			return fmt.Errorf("scene %s: %w", scene.ID, err)
		}
	}
	seen := map[string]bool{}
	for _, change := range section.PerformanceCues {
		if !slug.MatchString(change.ID) || seen[change.ID] || strings.TrimSpace(change.Notes) == "" {
			return fmt.Errorf("performance cues need distinct IDs and directions")
		}
		seen[change.ID] = true
		if err := checkAnchoredRanges(all, change.Anchors, true, nil); err != nil {
			return fmt.Errorf("performance cue %s: %w", change.ID, err)
		}
	}
	for _, effect := range section.Cues {
		for _, a := range effect.Anchors {
			start, _ := locateAnchor(all[a.Language], a.Start)
			first := textPosition{a.Start.Passage, start.Start}
			last := first
			if effect.Mode == "loop" {
				end, _ := locateAnchor(all[a.Language], a.End)
				last = textPosition{a.End.Passage, end.End}
			}
			for id, rests := range silent {
				window := ranges[id][a.Language]
				startsInside := !first.before(window.start) && first.before(window.end)
				if rests && (startsInside || (first.before(window.end) && window.start.before(last))) {
					return fmt.Errorf("cue %s overlaps deliberate silence in scene %s", effect.ID, id)
				}
			}
		}
		if effect.Kind != "music" {
			continue
		}
		if _, ok := scored[effect.SceneID]; !ok || effect.Mode != "loop" {
			return fmt.Errorf("music cue %s needs a scored scene and a timed entrance and exit", effect.ID)
		}
		for _, a := range effect.Anchors {
			first, _ := locateAnchor(all[a.Language], a.Start)
			last, _ := locateAnchor(all[a.Language], a.End)
			window := ranges[effect.SceneID][a.Language]
			if (textPosition{a.Start.Passage, first.Start}).before(window.start) ||
				window.end.before(textPosition{a.End.Passage, last.End}) {
				return fmt.Errorf("music cue %s extends outside scene %s", effect.ID, effect.SceneID)
			}
		}
		scored[effect.SceneID] = true
	}
	for id, exists := range scored {
		if !exists {
			return fmt.Errorf("scene %s has a score brief but no planned music cue", id)
		}
	}
	return nil
}

func passageDirection(section sectionMetadata, pair narrationPair, passage int) string {
	var notes []string
	for _, voice := range section.Delivery {
		if voice.Language == pair.Language && voice.Persona == pair.Persona {
			notes = append(notes, voice.Notes)
			break
		}
	}
	for _, scene := range section.ProductionScenes {
		for _, a := range scene.Ranges {
			if a.Language != pair.Language || passage < a.Start.Passage || passage > a.End.Passage {
				continue
			}
			window := "For this passage"
			if passage == a.Start.Passage {
				window += fmt.Sprintf(", starting at %q", a.Start.Phrase)
			}
			if passage == a.End.Passage {
				window += fmt.Sprintf(", through %q", a.End.Phrase)
			}
			notes = append(notes, fmt.Sprintf("%s: tone %s. Pace %s. Pauses %s. Dialogue %s.",
				window, scene.Voice.Tone, scene.Voice.Pace, scene.Voice.Pauses, scene.Voice.Dialogue))
		}
	}
	for _, change := range section.PerformanceCues {
		for _, a := range change.Anchors {
			if a.Language == pair.Language && a.Start.Passage == passage {
				notes = append(notes, fmt.Sprintf("At %q (occurrence %d when specified): %s", a.Start.Phrase, a.Start.Occurrence, change.Notes))
			}
		}
	}
	return strings.Join(notes, "\n")
}
