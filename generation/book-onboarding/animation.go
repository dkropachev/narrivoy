package main

import (
	"fmt"
	"strings"
)

const animationSectionLimit = 1800

const animationPrompt = `Plan ordered shots of character or environmental motion supported by the manuscript. Describe who moves, what they do, and what should be visible. Each illustration brief must specify one standalone still as a visual reference. Describe alternate poses, crops, moving parts and layered timing in the shot action. Anchor the same action in every narration language using exact start and end phrases in a single passage. Keep windows in narration order and leave them disjoint. Cite evidence inside the source-language window. Use the wording in the final translations when choosing anchors. Provide one to twenty-four shots.`

type animatedShot struct {
	ID             string            `json:"id"`
	IllustrationID string            `json:"illustrationId"`
	Action         string            `json:"action"`
	Evidence       anchor            `json:"evidence"`
	Anchors        []languageAnchors `json:"anchors"`
}

type shotTiming struct {
	ID           string `json:"id"`
	Section      int    `json:"section"`
	Passage      int    `json:"passage"`
	Action       string `json:"action"`
	Illustration string `json:"illustration"`
	ClipID       string `json:"clipId"`
	StartMs      int    `json:"startMs"`
	EndMs        int    `json:"endMs"`
}

func metadataRevisionPrefix(config configuration, storyID string, revision int) string {
	prefix := storyID + "/metadata"
	if config.AnimatedScenes {
		prefix += "/animation"
	}
	return fmt.Sprintf("%s/revision-%d", prefix, revision)
}

func validateAnimation(config configuration, source sectionSource, shots []animatedShot, illustrations map[string]bool, allScripts map[string][]string) error {
	if len(shots) == 0 || len(shots) > 24 {
		return fmt.Errorf("provide one to twenty-four animated shots for this section")
	}
	type position struct{ passage, end int }
	previous := map[string]position{}
	seen := map[string]bool{}
	for _, shot := range shots {
		if !slug.MatchString(shot.ID) || seen[shot.ID] || !illustrations[shot.IllustrationID] || strings.TrimSpace(shot.Action) == "" {
			return fmt.Errorf("each animated shot needs a distinct slug, an illustration reference and an action")
		}
		seen[shot.ID] = true
		evidence, err := locateAnchor(source.Passages, shot.Evidence)
		if err != nil {
			return fmt.Errorf("animated shot %s source evidence: %w", shot.ID, err)
		}
		languages := targetLanguages(config)
		for _, a := range shot.Anchors {
			if !languages[a.Language] {
				return fmt.Errorf("animated shot %s has unexpected or duplicate %s anchors", shot.ID, a.Language)
			}
			delete(languages, a.Language)
			start, err := locateAnchor(allScripts[a.Language], a.Start)
			if err != nil {
				return fmt.Errorf("animated shot %s %s start: %w", shot.ID, a.Language, err)
			}
			end, err := locateAnchor(allScripts[a.Language], a.End)
			if err != nil {
				return fmt.Errorf("animated shot %s %s end: %w", shot.ID, a.Language, err)
			}
			last := previous[a.Language]
			if a.Start.Passage != a.End.Passage || end.End <= start.Start ||
				a.Start.Passage < last.passage || (a.Start.Passage == last.passage && start.Start < last.end) {
				return fmt.Errorf("animated shot %s %s must have an ordered, non-overlapping range inside one passage", shot.ID, a.Language)
			}
			if a.Language == config.SourceLanguage && (shot.Evidence.Passage != a.Start.Passage || evidence.Start < start.Start || evidence.End > end.End) {
				return fmt.Errorf("animated shot %s evidence must fall inside its source narration range", shot.ID)
			}
			previous[a.Language] = position{a.End.Passage, end.End}
		}
		if len(languages) != 0 {
			return fmt.Errorf("animated shot %s is missing anchors for a narration language", shot.ID)
		}
	}
	return nil
}

func appendShotTimings(out *timeline, story string, section int, shots []animatedShot, text []string, offsets []int, takes []take, language string) error {
	for _, shot := range shots {
		for _, a := range shot.Anchors {
			if a.Language != language {
				continue
			}
			start, err := timedAnchor(text, offsets, takes, a.Start, false)
			if err != nil {
				return fmt.Errorf("animated shot %s start: %w", shot.ID, err)
			}
			end, err := timedAnchor(text, offsets, takes, a.End, true)
			if err != nil {
				return fmt.Errorf("animated shot %s end: %w", shot.ID, err)
			}
			if end <= start || (len(out.Animation) > 0 && start < out.Animation[len(out.Animation)-1].EndMs) || end > out.DurationMs {
				return fmt.Errorf("animated shot %s overlaps or has an invalid verified time range", shot.ID)
			}
			out.Animation = append(out.Animation, shotTiming{
				ID: fmt.Sprintf("%04d-%s", section+1, shot.ID), Section: section + 1, Passage: a.Start.Passage,
				Action: shot.Action, Illustration: bundlePath(illustrationPath(story, section, shot.IllustrationID)),
				ClipID: takes[a.Start.Passage-1].ClipID, StartMs: start, EndMs: end,
			})
		}
	}
	return nil
}
