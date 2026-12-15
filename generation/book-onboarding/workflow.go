package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

type cueAsset struct {
	Cue        cue
	Section    int
	File       string
	DurationMs int
}

type illustrationJob struct {
	Section int
	Brief   illustration
}

type passageTiming struct {
	Section     int            `json:"section"`
	Passage     int            `json:"passage"`
	StartMs     int            `json:"startMs"`
	EndMs       int            `json:"endMs"`
	ClipID      string         `json:"clipId"`
	ProviderURL string         `json:"providerUrl"`
	Script      string         `json:"script"`
	Timings     []speechTiming `json:"timings"`
}

type sceneTiming struct {
	ID           string `json:"id"`
	StartMs      int    `json:"startMs"`
	EndMs        int    `json:"endMs"`
	Illustration string `json:"illustration"`
	Silence      bool   `json:"silence"`
}

type timeline struct {
	DurationMs      int             `json:"durationMs"`
	Passages        []passageTiming `json:"passages"`
	Sound           []renderCue     `json:"sound"`
	Music           []renderCue     `json:"music"`
	Scenes          []sceneTiming   `json:"scenes,omitempty"`
	Animation       []shotTiming    `json:"animation,omitempty"`
	NarrationSHA256 string          `json:"narrationSha256,omitempty"`
}

type pairBundle struct {
	Language  string `json:"language"`
	Persona   string `json:"persona"`
	Narration string `json:"narration"`
	Sound     string `json:"sound"`
	Music     string `json:"music"`
	Timeline  string `json:"timeline"`
}

type storyBundle struct {
	ID            string       `json:"id"`
	Title         string       `json:"title"`
	Source        string       `json:"source"`
	Metadata      string       `json:"metadata"`
	Illustrations []string     `json:"illustrations"`
	CueAssets     []string     `json:"cueAssets"`
	MotionAssets  []string     `json:"motionAssets,omitempty"`
	Narrations    []pairBundle `json:"narrations"`
}

func bundlePath(path string) string { return relative("bundle", path) }

func timedAnchor(text []string, offsets []int, takes []take, a anchor, end bool) (int, error) {
	region, err := locateAnchor(text, a)
	if err != nil {
		return 0, err
	}
	timing := takes[a.Passage-1].Timings
	if end {
		for i := len(timing) - 1; i >= 0; i-- {
			if timing[i].Start < region.End && timing[i].End > region.Start {
				return offsets[a.Passage-1] + timing[i].EndMs, nil
			}
		}
	} else {
		for _, point := range timing {
			if point.End > region.Start && point.Start < region.End {
				return offsets[a.Passage-1] + point.StartMs, nil
			}
		}
	}
	return 0, fmt.Errorf("anchor %q has no verified speech timestamps", a.Phrase)
}

func buildTimeline(config configuration, source []sectionSource, metadata approvedMetadata, narration narrationResult, assets []cueAsset) (timeline, error) {
	result := timeline{DurationMs: narration.DurationMs, Sound: []renderCue{}, Music: []renderCue{}}
	texts := make([][]string, len(source))
	offsets := make([][]int, len(source))
	offset := 0
	for n, section := range source {
		texts[n] = scripts(config, section, metadata.Sections[n])[narration.Pair.Language]
		for i, take := range narration.Passages[n] {
			offsets[n] = append(offsets[n], offset)
			result.Passages = append(result.Passages, passageTiming{
				Section: n + 1, Passage: i + 1, StartMs: offset, EndMs: offset + take.DurationMs,
				ClipID: take.ClipID, ProviderURL: take.URL, Script: texts[n][i], Timings: take.Timings,
			})
			offset += take.DurationMs
		}
		if err := appendShotTimings(&result, metadata.Story.ID, n, metadata.Sections[n].Animation,
			texts[n], offsets[n], narration.Passages[n], narration.Pair.Language); err != nil {
			return result, err
		}
	}
	for n, section := range metadata.Sections {
		for _, scene := range section.ProductionScenes {
			for _, a := range scene.Ranges {
				if a.Language != narration.Pair.Language {
					continue
				}
				start, err := timedAnchor(texts[n], offsets[n], narration.Passages[n], a.Start, false)
				if err != nil {
					return result, err
				}
				end, err := timedAnchor(texts[n], offsets[n], narration.Passages[n], a.End, true)
				if err != nil {
					return result, err
				}
				if start >= end || (len(result.Scenes) > 0 && start < result.Scenes[len(result.Scenes)-1].EndMs) {
					return result, fmt.Errorf("scene %s has overlapping or invalid verified timings", scene.ID)
				}
				result.Scenes = append(result.Scenes, sceneTiming{fmt.Sprintf("%04d-%s", n+1, scene.ID), start, end,
					bundlePath(illustrationPath(metadata.Story.ID, n, scene.IllustrationID)), scene.Silence})
			}
		}
	}
	expected := 0
	for _, section := range metadata.Sections {
		for _, effect := range section.Cues {
			if effect.Kind == "music" {
				expected++
			}
		}
	}
	for _, asset := range assets {
		effect, n := asset.Cue, asset.Section
		for _, anchors := range effect.Anchors {
			if anchors.Language != narration.Pair.Language {
				continue
			}
			start, err := timedAnchor(texts[n], offsets[n], narration.Passages[n], anchors.Start, false)
			if err != nil {
				return result, err
			}
			end := min(narration.DurationMs, start+min(effect.DurationMs, asset.DurationMs))
			if effect.Mode == "loop" {
				end, err = timedAnchor(texts[n], offsets[n], narration.Passages[n], anchors.End, true)
				if err != nil {
					return result, err
				}
			}
			if start >= end || start < 0 || end > narration.DurationMs {
				return result, fmt.Errorf("cue %s has no usable time range", effect.ID)
			}
			point := renderCue{
				ID: fmt.Sprintf("%04d-%s-%s", n+1, effect.Kind, effect.ID), Asset: bundlePath(asset.File), Kind: effect.Mode,
				StartMs: start, EndMs: end, GainDB: effect.GainDB, FadeInMs: min(150, (end-start)/4), FadeOutMs: min(240, (end-start)/4),
			}
			point.SpeechRelative = len(metadata.Sections[n].ProductionScenes) > 0
			if effect.FadeInMs != nil {
				point.FadeInMs = min(*effect.FadeInMs, (end-start)/2)
			}
			if effect.FadeOutMs != nil {
				point.FadeOutMs = min(*effect.FadeOutMs, (end-start)/2)
			}
			for _, scene := range result.Scenes {
				if scene.Silence && start < scene.EndMs && end > scene.StartMs {
					return result, fmt.Errorf("cue %s overlaps deliberate silence in scene %s", effect.ID, scene.ID)
				}
			}
			if effect.Kind == "sound" {
				result.Sound = append(result.Sound, point)
			} else {
				result.Music = append(result.Music, point)
			}
		}
	}
	if len(result.Music) != expected {
		return result, fmt.Errorf("planned music is missing from the verified timeline")
	}
	return result, nil
}

func renderTracks(ctx context.Context, s *runState, e engine, p providers, source []sectionSource, metadata approvedMetadata, narration narrationResult, assets []cueAsset) (pairBundle, error) {
	var bundle pairBundle
	err := e.worker(ctx, func() error {
		id := metadata.Story.ID + "/narration/" + narration.Pair.key() + "/timed-tracks"
		base := filepath.Dir(narration.Path)
		times, err := buildTimeline(s.data.Config, source, metadata, narration, assets)
		if err != nil {
			_, err = checkpoint(ctx, s, id, narration, func() (stepResult[pairBundle], error) { return stepResult[pairBundle]{}, err })
			return err
		}
		bindings := make([]artifact, len(assets)+1)
		for i, asset := range assets {
			bindings[i], err = s.artifact(asset.File)
			if err != nil {
				return err
			}
		}
		bindings[len(assets)], err = s.artifact(narration.Path)
		if err != nil {
			return err
		}
		if len(times.Animation) > 0 || len(times.Scenes) > 0 {
			times.NarrationSHA256 = bindings[len(assets)].SHA256
		}
		input := map[string]any{"timeline": times, "media": bindings, "renderVersion": 2, "reviewModel": s.data.Config.AudioReviewModel, "transport": s.data.CodexTransport}
		bundle, err = checkpoint(ctx, s, id, input, func() (stepResult[pairBundle], error) {
			var out stepResult[pairBundle]
			makeTrack := func(name string, cues []renderCue) (string, error) {
				result := filepath.Join(base, name+".wav")
				request := filepath.Join(s.root, "provider", filepath.FromSlash(id), name+".json")
				render := append([]renderCue{}, cues...)
				for i := range render {
					render[i].Asset = filepath.Join(s.root, "bundle", render[i].Asset)
				}
				if err := p.mix(ctx, request, filepath.Join(s.root, result), times.DurationMs, render, filepath.Join(s.root, narration.Path)); err != nil {
					return result, err
				}
				return result, checkAudioDuration(ctx, filepath.Join(s.root, result), times.DurationMs)
			}
			sound, err := makeTrack("sound", times.Sound)
			if err != nil {
				return out, err
			}
			music, err := makeTrack("music", times.Music)
			if err != nil {
				return out, err
			}
			var excerpts []audioSample
			for i, group := range [][]renderCue{times.Sound, times.Music} {
				if len(group) == 0 {
					continue
				}
				file, label := sound, "sound effects"
				if i == 1 {
					file, label = music, "instrumental music"
				}
				selected := []renderCue{group[0]}
				if len(group) > 1 {
					selected = append(selected, group[len(group)-1])
				}
				for _, sample := range selected {
					start := max(0, sample.StartMs-200)
					duration := min(9000, min(times.DurationMs, sample.EndMs+500)-start)
					excerpts = append(excerpts, audioSample{filepath.Join(s.root, file), label + " at cue " + sample.ID, start, duration})
					mixed := filepath.Join(s.root, "provider", filepath.FromSlash(id), sample.ID+"-review.wav")
					args := []string{"-nostdin", "-v", "error", "-y"}
					for _, track := range []string{narration.Path, sound, music} {
						args = append(args, "-ss", seconds(start), "-i", filepath.Join(s.root, track))
					}
					args = append(args, "-filter_complex", "amix=inputs=3:duration=first:normalize=0,alimiter=limit=0.95:level=false:latency=true",
						"-t", seconds(duration), "-c:a", "pcm_s16le", mixed)
					if _, err := command(ctx, "ffmpeg", args...); err != nil {
						return out, err
					}
					excerpts = append(excerpts, audioSample{mixed, "Narration mix at cue " + sample.ID, 0, duration})
				}
			}
			if len(excerpts) > 0 {
				review, requestID, err := p.media.Listen(ctx, s.data.Config.AudioReviewModel,
					"Check the solo excerpts for unwanted speech, seams and cuts. Compare the mixed excerpts: the marked cue should be audible and the nearby narration should remain clear. Some lead-in and tail silence is intentional.", excerpts)
				out.Findings = review.Findings
				if requestID != "" {
					out.ProviderIDs = []string{requestID}
				}
				if err != nil {
					return out, err
				}
				if !review.Approved {
					return out, fmt.Errorf("review rejected the timed tracks")
				}
			}
			timelinePath := filepath.Join(base, "timeline.json")
			if err := writeJSON(filepath.Join(s.root, timelinePath), times); err != nil {
				return out, err
			}
			out.Value = pairBundle{narration.Pair.Language, narration.Pair.Persona, bundlePath(narration.Path), bundlePath(sound), bundlePath(music), bundlePath(timelinePath)}
			out.Paths = []string{sound, music, timelinePath, narration.Path}
			return out, nil
		})
		return err
	})
	return bundle, err
}

func approveStory(ctx context.Context, s *runState, e engine, doc sourceDocument, story storyPlan, source []sectionSource, sourcePath, metadataPath string) (approvedMetadata, error) {
	return checkpoint(ctx, s, story.ID+"/metadata/approval", []any{s.data.Config, s.data.Refs, story, source, "scene-plan-v1"}, func() (stepResult[approvedMetadata], error) {
		var out stepResult[approvedMetadata]
		var err error
		out.Value, err = produceMetadata(ctx, s, e, story, source)
		if err != nil {
			var rejected *metadataRejection
			if errors.As(err, &rejected) {
				out.Findings = rejected.findings
			}
			return out, err
		}
		if err := atomicFile(filepath.Join(s.root, sourcePath), func(w io.Writer) error {
			_, err := io.WriteString(w, doc.Text[story.Source.Start:story.Source.End])
			return err
		}); err != nil {
			return out, err
		}
		document := struct {
			approvedMetadata
			Source []sectionSource `json:"sourceSections"`
		}{out.Value, source}
		out.Paths = []string{sourcePath, metadataPath}
		for i := range source {
			review := fmt.Sprintf("%s/review-%04d", metadataRevisionPrefix(s.data.Config, story.ID, out.Value.Revision), i+1)
			s.mu.Lock()
			evidence := s.data.Stages[review]
			s.mu.Unlock()
			if evidence.Status != "complete" || evidence.Output == nil || !s.valid(*evidence.Output) {
				return out, fmt.Errorf("approved metadata is missing verified reviewer evidence for section %d", i+1)
			}
			out.Paths = append(out.Paths, evidence.Output.Path)
			for _, original := range evidence.Artifacts {
				if !s.valid(original) {
					return out, fmt.Errorf("approved metadata is missing original reviewer evidence for section %d", i+1)
				}
				out.Paths = append(out.Paths, original.Path)
			}
		}
		return out, writeJSON(filepath.Join(s.root, metadataPath), document)
	})
}

func processStoryMedia(ctx context.Context, s *runState, e engine, p providers, source []sectionSource, draft approvedMetadata, approvals []string, bundle storyBundle) (storyBundle, error) {
	story := draft.Story
	var illustrations []illustrationJob
	var assets []cueAsset
	for n, section := range draft.Sections {
		for _, image := range section.Illustrations {
			illustrations = append(illustrations, illustrationJob{n, image})
		}
		for _, effect := range section.Cues {
			for _, scene := range section.ProductionScenes {
				if effect.Kind == "music" && effect.SceneID == scene.ID && scene.Score != nil {
					effect.Score = scene.Score
				}
			}
			assets = append(assets, cueAsset{Cue: effect, Section: n})
		}
	}
	imagePaths := make([]string, len(illustrations))
	layerPaths := make([][]string, len(draft.Sections))
	pairOutputs := make([]pairBundle, len(s.data.Config.Narrations))
	cuesDone := make(chan struct{})
	var cueErr error
	finish := []func() error{
		func() error {
			defer close(cuesDone)
			cueErr = each(assets, func(i int, asset cueAsset) error {
				var err error
				assets[i].File, assets[i].DurationMs, err = makeCueAsset(ctx, s, e, p, story, asset.Section, asset.Cue)
				return err
			})
			return cueErr
		},
		func() error {
			if err := each(illustrations, func(i int, job illustrationJob) error {
				var err error
				imagePaths[i], err = makeIllustration(ctx, s, e, p, story, job.Section, draft.Sections[job.Section], job.Brief)
				return err
			}); err != nil {
				return err
			}
			return each(draft.Sections, func(n int, section sectionMetadata) error {
				var err error
				layerPaths[n], err = makeMotionArtwork(ctx, s, e, p, story, n, section.Animation)
				return err
			})
		},
		func() error {
			return each(s.data.Config.Narrations, func(i int, pair narrationPair) error {
				narration, err := createNarration(ctx, s, e, p, source, draft, pair, approvals)
				if err != nil {
					return fmt.Errorf("%s: %w", pair.key(), err)
				}
				<-cuesDone
				if cueErr != nil {
					return nil // The cue worker records the independent failure.
				}
				pairOutputs[i], err = renderTracks(ctx, s, e, p, source, draft, narration, assets)
				return err
			})
		},
	}
	if err := each(finish, func(_ int, work func() error) error { return work() }); err != nil {
		return bundle, fmt.Errorf("%s media: %w", story.ID, err)
	}
	bundle.Narrations = pairOutputs
	for _, path := range imagePaths {
		bundle.Illustrations = append(bundle.Illustrations, bundlePath(path))
	}
	for _, paths := range layerPaths {
		bundle.MotionAssets = append(bundle.MotionAssets, paths...)
	}
	for _, asset := range assets {
		bundle.CueAssets = append(bundle.CueAssets, bundlePath(asset.File))
	}
	return bundle, nil
}

func workflow(ctx context.Context, s *runState, e engine, p providers, approvals []string) error {
	extracted, err := checkpoint(ctx, s, "extract", s.data.Source, func() (stepResult[sourceDocument], error) {
		var out stepResult[sourceDocument]
		value, err := extract(ctx, filepath.Join(s.root, s.data.Source.Path))
		if err == nil && len(value.Parts) == 1 && strings.EqualFold(value.Parts[0].Location, filepath.Base(s.data.Source.Path)) {
			value.Parts[0].Location = s.data.SourceName
		}
		if err != nil {
			return out, err
		}
		out.Value = value
		out.Paths = []string{"bundle/source.txt"}
		return out, atomicFile(filepath.Join(s.root, out.Paths[0]), func(w io.Writer) error {
			_, err := io.WriteString(w, value.Text)
			return err
		})
	})
	if err != nil {
		return fmt.Errorf("manuscript extraction: %w", err)
	}
	layout, err := checkpoint(ctx, s, "source-manifest", []any{extracted, s.data.Config.SourceLanguage, s.data.Config.BookID}, func() (stepResult[sourceMap], error) {
		var out stepResult[sourceMap]
		out.Value, err = planStories(ctx, s, e, extracted)
		if err != nil {
			return out, err
		}
		out.Paths = []string{"bundle/source-manifest.json"}
		return out, writeJSON(filepath.Join(s.root, out.Paths[0]), out.Value)
	})
	if err != nil {
		return fmt.Errorf("story boundaries: %w", err)
	}
	stories := make([]*storyBundle, len(layout.Stories))
	failures := make([]error, len(stories))
	var media sync.WaitGroup
	for i, story := range layout.Stories {
		if err := ctx.Err(); err != nil {
			failures[i] = err
			break
		}
		base := filepath.Join("bundle", "stories", story.ID)
		sourcePath := filepath.Join(base, "source.txt")
		metadataPath := filepath.Join(base, "production.json")
		limit := sectionLimit
		if s.data.Config.AnimatedScenes {
			limit = animationSectionLimit
		}
		passageBytes := passageLimit
		if s.data.Config.NarrationProvider == "codex" {
			passageBytes = 480
		}
		source := splitSections(extracted, story, limit, passageBytes)
		draft, err := approveStory(ctx, s, e, extracted, story, source, sourcePath, metadataPath)
		if err != nil {
			failures[i] = fmt.Errorf("%s metadata: %w", story.ID, err)
			continue
		}
		media.Add(1)
		go func() {
			defer media.Done()
			bundle := storyBundle{ID: story.ID, Title: story.Title, Source: bundlePath(sourcePath), Metadata: bundlePath(metadataPath)}
			value, err := processStoryMedia(ctx, s, e, p, source, draft, approvals, bundle)
			if err != nil {
				failures[i] = err
			} else {
				stories[i] = &value
			}
		}()
	}
	media.Wait()
	err = errors.Join(failures...)
	audioReview := "listening"
	if s.data.CodexTransport == "plain-codex" {
		audioReview = "visual and signal-level inspection"
	}
	bundle := struct {
		AudioReview string        `json:"audioReview"`
		BookID      string        `json:"bookId"`
		Language    string        `json:"sourceLanguage"`
		Source      string        `json:"source"`
		SourceMap   string        `json:"sourceManifest"`
		Stories     []storyBundle `json:"stories"`
		Incomplete  []string      `json:"incompleteStories"`
	}{audioReview, s.data.Config.BookID, s.data.Config.SourceLanguage, "source.txt", "source-manifest.json", []storyBundle{}, []string{}}
	for i, story := range stories {
		if story != nil {
			bundle.Stories = append(bundle.Stories, *story)
		} else {
			bundle.Incomplete = append(bundle.Incomplete, layout.Stories[i].ID)
		}
	}
	index := "bundle/index.json"
	if writeErr := writeJSON(filepath.Join(s.root, index), bundle); writeErr != nil {
		return errors.Join(err, writeErr)
	}
	artifact, hashErr := s.artifact(index)
	if hashErr != nil {
		return errors.Join(err, hashErr)
	}
	state := "complete"
	if err != nil {
		state = "blocked"
		if ctx.Err() != nil {
			state = "interrupted"
		}
	}
	return errors.Join(err, s.update("bundle", stage{Status: state, InputHash: s.data.Source.SHA256, Output: &artifact}))
}

func copyInput(from, to string) error {
	src, err := os.Open(from)
	if err != nil {
		return err
	}
	defer src.Close()
	return atomicFile(to, func(w io.Writer) error {
		_, err := io.Copy(w, src)
		return err
	})
}
