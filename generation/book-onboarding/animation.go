package main

import (
	"fmt"
	"strings"
)

const animationSectionLimit = 1800

const animationPrompt = `Plan ordered shots of character or environmental motion supported by the manuscript. Describe who moves, what they do, and what should be visible. Each illustration brief must specify one standalone still as a visual reference. Describe alternate poses, crops, moving parts and layered timing in the shot action. Anchor the same action in every narration language using exact start and end phrases in a single passage. Keep windows in narration order and leave them disjoint. Cite evidence inside the source-language window. Use the wording in the final translations when choosing anchors. Provide one to twenty-four shots. Set still true only for a deliberate hold with no layers or background. A still shot can switch illustrations at its exact start phrase. For shots with motion, provide background (the plate with the moving objects removed), and layers in back-to-front order. For each layer give a cutout brief, width and height as fractions of the frame, from and to poses (x and y as fractions of the frame, scale, turn in degrees around the left edge, opacity), and exact motion start/end anchors for each narration language inside the shot. Hold the initial pose before its motion and the final pose after. The referenced illustration is the initial reduced-motion still. Optionally give stillAfter, an approved illustration ID for the final pose, or an empty string. Choose a few readable motions with clear silhouettes.`

const reuseMotionBackground = "Set useStillAsBackground true and leave background empty when the moving subjects enter from outside the approved still or the motion is a separate overlay and the approved still works unchanged as the plate."

type animatedShot struct {
	ID                   string            `json:"id"`
	IllustrationID       string            `json:"illustrationId"`
	Action               string            `json:"action"`
	Evidence             anchor            `json:"evidence"`
	Anchors              []languageAnchors `json:"anchors"`
	StillAfter           string            `json:"stillAfter,omitempty"`
	Still                bool              `json:"still,omitempty"`
	Background           string            `json:"background,omitempty"`
	Layers               []movingLayer     `json:"layers,omitempty"`
	UseStillAsBackground bool              `json:"useStillAsBackground,omitempty"`
}

type shotTiming struct {
	ID           string        `json:"id"`
	Section      int           `json:"section"`
	Passage      int           `json:"passage"`
	Action       string        `json:"action"`
	Illustration string        `json:"illustration"`
	ClipID       string        `json:"clipId"`
	StartMs      int           `json:"startMs"`
	EndMs        int           `json:"endMs"`
	StillAfter   string        `json:"stillAfter,omitempty"`
	Background   string        `json:"background,omitempty"`
	Layers       []layerTiming `json:"layers,omitempty"`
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
		if shot.StillAfter != "" && (len(shot.Layers) == 0 || !illustrations[shot.StillAfter]) {
			return fmt.Errorf("shot %s final still needs layers and an approved illustration", shot.ID)
		}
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
		if err := validateLayers(shot, allScripts); err != nil {
			return err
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
			timed := shotTiming{
				ID: fmt.Sprintf("%04d-%s", section+1, shot.ID), Section: section + 1, Passage: a.Start.Passage,
				Action: shot.Action, Illustration: bundlePath(illustrationPath(story, section, shot.IllustrationID)),
				ClipID: takes[a.Start.Passage-1].ClipID, StartMs: start, EndMs: end,
			}
			if len(shot.Layers) > 0 {
				if shot.StillAfter != "" {
					timed.StillAfter = bundlePath(illustrationPath(story, section, shot.StillAfter))
				}
				timed.Background = bundlePath(layerPath(story, section, shot.ID, "background"))
				if shot.UseStillAsBackground {
					timed.Background = timed.Illustration
				}
			}
			for _, layer := range shot.Layers {
				for _, motion := range layer.Motion {
					if motion.Language != language {
						continue
					}
					from, err := timedAnchor(text, offsets, takes, motion.Start, false)
					if err != nil {
						return err
					}
					to, err := timedAnchor(text, offsets, takes, motion.End, true)
					if err != nil {
						return err
					}
					if from < start || to > end || to <= from {
						return fmt.Errorf("layer %s has an invalid verified motion range", layer.ID)
					}
					timed.Layers = append(timed.Layers, layerTiming{
						bundlePath(layerPath(story, section, shot.ID, layer.ID)), layer.Width, layer.Height,
						from, to, layer.From, layer.To,
					})
				}
			}
			out.Animation = append(out.Animation, timed)
		}
	}
	return nil
}

type layerPose struct {
	X       float64 `json:"x"`
	Y       float64 `json:"y"`
	Scale   float64 `json:"scale"`
	Turn    float64 `json:"turn"`
	Opacity float64 `json:"opacity"`
}

type movingLayer struct {
	ID     string            `json:"id"`
	Brief  string            `json:"brief"`
	Width  float64           `json:"width"`
	Height float64           `json:"height"`
	From   layerPose         `json:"from"`
	To     layerPose         `json:"to"`
	Motion []languageAnchors `json:"motion"`
}

type layerTiming struct {
	Image   string    `json:"image"`
	Width   float64   `json:"width"`
	Height  float64   `json:"height"`
	StartMs int       `json:"startMs"`
	EndMs   int       `json:"endMs"`
	From    layerPose `json:"from"`
	To      layerPose `json:"to"`
}

func layerPath(story string, section int, shot, layer string) string {
	return illustrationPath(story, section, "motion-"+shot+"-"+layer)
}

func validateLayers(shot animatedShot, scripts map[string][]string) error {
	if shot.Still && (len(shot.Layers) > 0 || strings.TrimSpace(shot.Background) != "" || shot.UseStillAsBackground) {
		return fmt.Errorf("shot %s is marked as a deliberate still and has motion artwork", shot.ID)
	}
	if len(shot.Layers) == 0 {
		return nil
	}
	if shot.UseStillAsBackground && strings.TrimSpace(shot.Background) != "" {
		return fmt.Errorf("shot %s cannot edit and reuse the same background plate", shot.ID)
	}
	if (!shot.UseStillAsBackground && strings.TrimSpace(shot.Background) == "") || len(shot.Layers) > 6 {
		return fmt.Errorf("shot %s needs a background brief and at most six moving layers", shot.ID)
	}
	ranges := map[string]languageAnchors{}
	all := map[string][]string{}
	for _, a := range shot.Anchors {
		ranges[a.Language] = a
		all[a.Language] = scripts[a.Language]
	}
	seen := map[string]bool{}
	for _, layer := range shot.Layers {
		if !slug.MatchString(layer.ID) || layer.ID == "background" || seen[layer.ID] || strings.TrimSpace(layer.Brief) == "" ||
			layer.Width <= 0 || layer.Width > 1 || layer.Height <= 0 || layer.Height > 1 {
			return fmt.Errorf("shot %s has an invalid layer", shot.ID)
		}
		seen[layer.ID] = true
		for _, pose := range []layerPose{layer.From, layer.To} {
			if pose.X < -1 || pose.X > 1 || pose.Y < -1 || pose.Y > 1 ||
				pose.Scale <= 0 || pose.Scale > 3 || pose.Opacity < 0 || pose.Opacity > 1 ||
				pose.Turn < -90 || pose.Turn > 90 {
				return fmt.Errorf("shot %s layer %s has an invalid pose", shot.ID, layer.ID)
			}
		}
		err := checkAnchoredRanges(all, layer.Motion, false, func(a languageAnchors, start, end span) error {
			shotRange := ranges[a.Language]
			first, _ := locateAnchor(all[a.Language], shotRange.Start)
			last, _ := locateAnchor(all[a.Language], shotRange.End)
			if a.Start.Passage != shotRange.Start.Passage || a.End.Passage != shotRange.End.Passage ||
				start.Start < first.Start || end.End > last.End {
				return fmt.Errorf("%s motion extends outside its shot", a.Language)
			}
			return nil
		})
		if err != nil {
			return fmt.Errorf("shot %s layer %s: %w", shot.ID, layer.ID, err)
		}
	}
	return nil
}
