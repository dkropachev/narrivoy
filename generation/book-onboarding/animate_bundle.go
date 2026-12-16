package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	sdk "github.com/dkropachev/universal-ai-sdk"
)

var revisionHash = regexp.MustCompile(`^[a-f0-9]{64}$`)

type verifiedBundle struct {
	Source            string        `json:"source"`
	SourceMap         string        `json:"sourceManifest"`
	Stories           []storyBundle `json:"stories"`
	Incomplete        []string      `json:"incompleteStories"`
	DeferredAnimation bool          `json:"deferredAnimation,omitempty"`
}

func (b verifiedBundle) paths() []string {
	paths := []string{b.Source, b.SourceMap}
	for _, story := range b.Stories {
		paths = append(paths, story.Source, story.Metadata)
		paths = append(paths, story.Illustrations...)
		paths = append(paths, story.CueAssets...)
		paths = append(paths, story.MotionAssets...)
		for _, take := range story.Narrations {
			paths = append(paths, take.Narration, take.Sound, take.Music, take.Timeline)
		}
	}
	slices.Sort(paths)
	return slices.Compact(paths)
}

func animateBundle(ctx context.Context, project string, original *runState, base, picture string, plain bool) (err error) {
	record := original.data.Stages["bundle"]
	if !revisionHash.MatchString(base) || record.Status != "complete" || record.Output == nil || record.Output.SHA256 != base {
		return fmt.Errorf("animation needs the current verified bundle")
	}
	if cfg := original.data.Config; len(cfg.Narrations) > 0 && cfg.NarrationProvider != "codex" && record.SunoReviewPolicy != sunoReviewPolicy {
		if original.data.BundleRevision != "" {
			return fmt.Errorf("start a new run to verify the Suno narration under the current listening checks before generating animation")
		}
		return fmt.Errorf("resume onboarding to verify the Suno narration under the current listening checks before generating animation")
	}
	if picture == "" {
		var approval struct{ Base, State, Editorial string }
		if err := readJSON(filepath.Join(original.root, "studio-animation.json"), &approval); err != nil ||
			approval.Base != base || approval.State != "queued" || !revisionHash.MatchString(approval.Editorial) {
			return fmt.Errorf("approve the text and illustrations in Review Studio before generating animation")
		}
	} else {
		var approval struct {
			Base     string
			Pictures map[string]string
		}
		if err := readJSON(filepath.Join(original.root, "studio-picture-animation.json"), &approval); err != nil ||
			approval.Base != base || approval.Pictures[picture] != "queued" {
			return fmt.Errorf("approve this illustration before generating its animation")
		}
	}
	revisions := filepath.Join(original.root, "bundle-revisions")
	source := filepath.Join(original.root, "bundle")
	if revision := original.data.BundleRevision; revision != "" {
		if revision != base {
			return fmt.Errorf("animation request targets a different bundle revision")
		}
		source = filepath.Join(revisions, base)
	}
	root := filepath.Join(original.root, "animation-work", base)
	candidate := &runState{root: root, data: original.data}
	candidate.data.Stages = map[string]stage{}
	if err := readJSON(filepath.Join(root, "manifest.json"), &candidate.data); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if plain {
		candidate.data.CodexTransport = "plain-codex"
	}
	index, indexData, err := seedMotionBundle(original, candidate, source, base)
	if err != nil {
		return err
	}
	stories := index.Stories
	if picture != "" {
		i := slices.IndexFunc(stories, func(story storyBundle) bool { return slices.Contains(story.Illustrations, picture) })
		if i < 0 {
			return fmt.Errorf("approved illustration is missing from the verified bundle")
		}
		stories = stories[i : i+1]
	}
	var backend sdk.Backend = codexBackend(filepath.Join(project, runtimeDirectory, "sdk"))
	media := defaultMediaServices()
	if candidate.data.CodexTransport == "plain-codex" {
		client := &plainCodex{project: project, model: candidate.data.Config.CodexModel}
		backend, media = client, client
	}
	team, e, err := newTeam(backend, project, candidate.data.Config.CodexModel, candidate.data.Config.MaxConcurrentAgents)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, team.Close()) }()
	for i := range stories {
		if err := animateStory(ctx, candidate, e, providers{media: media}, &stories[i], index.DeferredAnimation, picture); err != nil {
			return err
		}
	}
	if picture != "" {
		return nil
	}
	return activateMotionBundle(ctx, original, candidate, index, indexData, revisions, base)
}

func seedMotionBundle(original, candidate *runState, source, base string) (verifiedBundle, map[string]json.RawMessage, error) {
	var index verifiedBundle
	var indexData map[string]json.RawMessage
	raw, err := os.ReadFile(filepath.Join(source, "index.json"))
	if err != nil {
		return index, nil, err
	}
	if digest(raw) != base {
		return index, nil, fmt.Errorf("animation bundle index changed after verification")
	}
	if err := json.Unmarshal(raw, &index); err != nil {
		return index, nil, err
	}
	if err := json.Unmarshal(raw, &indexData); err != nil {
		return index, nil, err
	}
	if len(index.Incomplete) != 0 || len(index.Stories) == 0 {
		return index, nil, fmt.Errorf("animation needs a complete bundle")
	}
	receipts := map[artifact]bool{}
	for name, stage := range original.data.Stages {
		if stage.Status != "complete" || (original.data.BundleRevision != "" && name != "bundle") {
			continue
		}
		for _, file := range stage.Artifacts {
			receipts[file] = true
		}
		if stage.Output != nil {
			receipts[*stage.Output] = true
		}
	}
	for _, path := range index.paths() {
		if !filepath.IsLocal(path) || filepath.Clean(path) != path {
			return index, nil, fmt.Errorf("invalid animation bundle path %q", path)
		}
		from := filepath.Join(source, path)
		actual, err := filepath.EvalSymlinks(from)
		if err != nil {
			return index, nil, err
		}
		expected, err := filepath.EvalSymlinks(source)
		if err != nil {
			return index, nil, err
		}
		if actual != filepath.Join(expected, path) {
			return index, nil, fmt.Errorf("animation bundle asset is a symlink: %s", path)
		}
		sha, err := fileHash(from)
		if err != nil {
			return index, nil, err
		}
		relative := filepath.Join("bundle", path)
		if !receipts[artifact{relative, sha}] {
			return index, nil, fmt.Errorf("animation bundle asset changed after verification: %s", path)
		}
		if err := linkBundleAsset(from, filepath.Join(candidate.root, relative)); err != nil {
			return index, nil, err
		}
	}
	return index, indexData, nil
}

// Install a new directory entry so edits to a staged JSON file never reach its
// verified source. The work directory and bundle revisions share a filesystem.
func linkBundleAsset(source, destination string) error {
	if err := os.MkdirAll(filepath.Dir(destination), 0700); err != nil {
		return err
	}
	if err := os.Remove(destination); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return os.Link(source, destination)
}

type motionPlan struct {
	Still                bool          `json:"still"`
	Background           string        `json:"background"`
	Layers               []movingLayer `json:"layers"`
	UseStillAsBackground bool          `json:"useStillAsBackground,omitempty"`
}

type verifiedTake struct {
	path string
	lang string
	data timeline
	raw  map[string]json.RawMessage
}

func animateStory(ctx context.Context, work *runState, e engine, p providers, story *storyBundle, deferred bool, picture string) error {
	if !slug.MatchString(story.ID) {
		return fmt.Errorf("invalid story ID %q", story.ID)
	}
	bundle := filepath.Join(work.root, "bundle")
	var document map[string]json.RawMessage
	if err := readJSON(filepath.Join(bundle, story.Metadata), &document); err != nil {
		return err
	}
	var sections []map[string]json.RawMessage
	if err := json.Unmarshal(document["sections"], &sections); err != nil {
		return err
	}
	var takes []verifiedTake
	for _, narration := range story.Narrations {
		n := verifiedTake{path: filepath.Join(bundle, narration.Timeline), lang: narration.Language}
		if err := readJSON(n.path, &n.raw); err != nil {
			return err
		}
		if err := readJSON(n.path, &n.data); err != nil {
			return err
		}
		takes = append(takes, n)
	}
	type missingShot struct{ section, shot int }
	var missing []missingShot
	shots := make([][]animatedShot, len(sections))
	scripts := make([]map[string][]string, len(sections))
	pictures := make(map[string]bool, len(story.Illustrations))
	for _, path := range story.Illustrations {
		pictures[path] = true
	}
	for section, fields := range sections {
		if raw := fields["animation"]; len(raw) > 0 {
			if err := json.Unmarshal(raw, &shots[section]); err != nil {
				return err
			}
		}
		for i, shot := range shots[section] {
			if !shot.Still && (deferred || len(shot.Layers) == 0) {
				path := bundlePath(illustrationPath(story.ID, section, shot.IllustrationID))
				if picture != "" && picture != path {
					continue
				}
				if !slug.MatchString(shot.ID) || !slug.MatchString(shot.IllustrationID) ||
					!pictures[path] {
					return fmt.Errorf("shot %q needs an approved illustration", shot.ID)
				}
				missing = append(missing, missingShot{section, i})
			}
		}
		scripts[section] = map[string][]string{}
		for _, take := range takes {
			text, _, _, err := animationInputs(take.data, section)
			if err != nil {
				return err
			}
			scripts[section][take.lang] = text
		}
	}
	if len(missing) == 0 {
		return nil
	}
	assets := make([][]string, len(missing))
	err := each(missing, func(i int, job missingShot) error {
		shot := &shots[job.section][job.shot]
		if len(shot.Layers) == 0 {
			plan, err := planMotion(ctx, work, e, story.ID, job.section, *shot, scripts[job.section], nil)
			if err != nil {
				return fmt.Errorf("%s: %w", shot.ID, err)
			}
			applyMotionPlan(shot, plan)
		}
		repaired, err := savedMotionRepair(work, story.ID, job.section, *shot, scripts[job.section])
		if err != nil {
			return err
		}
		if repaired != nil {
			applyMotionPlan(shot, *repaired)
		}
		render := func() ([]string, error) {
			// Verify exact speech coverage before spending any image calls.
			for _, n := range takes {
				if _, err := resolveAnimation(n, story.ID, job.section, []animatedShot{*shot}); err != nil {
					return nil, err
				}
			}
			return makeMotionArtwork(ctx, work, e, p, storyPlan{ID: story.ID}, job.section, []animatedShot{*shot})
		}
		paths, err := render()
		var rejected *motionArtworkRejected
		if errors.As(err, &rejected) {
			plan, planErr := planMotion(ctx, work, e, story.ID, job.section, *shot, scripts[job.section], rejected)
			if planErr != nil {
				return errors.Join(err, fmt.Errorf("%s motion repair: %w", shot.ID, planErr))
			}
			applyMotionPlan(shot, plan)
			paths, err = render()
		}
		assets[i] = paths
		if err == nil {
			fmt.Fprintln(os.Stderr, "Animation shot ready:", shot.ID)
		}
		return err
	})
	if err != nil || picture != "" {
		return err
	}
	for _, paths := range assets {
		story.MotionAssets = append(story.MotionAssets, paths...)
	}
	for section := range sections {
		if len(shots[section]) != 0 {
			if err := setJSONField(sections[section], "animation", shots[section]); err != nil {
				return err
			}
		}
	}
	if err := setJSONField(document, "sections", sections); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(bundle, story.Metadata), document); err != nil {
		return err
	}
	for _, n := range takes {
		var animation []shotTiming
		for section, list := range shots {
			timed, err := resolveAnimation(n, story.ID, section, list)
			if err != nil {
				return err
			}
			if len(animation) != 0 && len(timed) != 0 && animation[len(animation)-1].EndMs > timed[0].StartMs {
				return fmt.Errorf("animation overlaps between sections in %s", n.lang)
			}
			animation = append(animation, timed...)
		}
		if err := setJSONField(n.raw, "animation", animation); err != nil {
			return err
		}
		if err := writeJSON(n.path, n.raw); err != nil {
			return err
		}
	}
	return nil
}

func animationInputs(times timeline, section int) ([]string, []int, []take, error) {
	var text []string
	var offsets []int
	var takes []take
	for _, passage := range times.Passages {
		if passage.Section != section+1 {
			continue
		}
		if passage.Passage != len(text)+1 || len(passage.Timings) == 0 {
			return nil, nil, nil, fmt.Errorf("section %d needs ordered passages with verified speech timings", section+1)
		}
		text = append(text, passage.Script)
		offsets = append(offsets, passage.StartMs)
		takes = append(takes, take{ClipID: passage.ClipID, Timings: passage.Timings})
	}
	return text, offsets, takes, nil
}

func resolveAnimation(n verifiedTake, story string, section int, shots []animatedShot) ([]shotTiming, error) {
	text, offsets, takes, err := animationInputs(n.data, section)
	if err != nil {
		return nil, err
	}
	output := timeline{DurationMs: n.data.DurationMs}
	err = appendShotTimings(&output, story, section, shots, text, offsets, takes, n.lang)
	if err == nil && len(output.Animation) != len(shots) {
		err = fmt.Errorf("section %d animation is missing verified %s cues", section+1, n.lang)
	}
	return output.Animation, err
}

const missingMotionPrompt = `Design one easily visible, story-supported motion inside the approved shot. Preserve the framing, identities and style of the attached still. Use a single subject layer if possible. Leave static parts in the background plate. Use exact subphrases of the approved anchor ranges from the verified scripts for each language. Choose distinct from and to poses that visibly convey the action. Give the subject's tight cutout size in fractions of the frame, and its upper-left position, including as it leaves the frame. If the manuscript explicitly calls for a held reaction or still, set still true, background empty and layers empty. Do not use a still for a physical action.`

func applyMotionPlan(shot *animatedShot, plan motionPlan) {
	shot.Still, shot.Background, shot.Layers = plan.Still, plan.Background, plan.Layers
	shot.UseStillAsBackground = plan.UseStillAsBackground
}

func motionPlanKey(story string, section int, shot string) string {
	return fmt.Sprintf("%s/animation/section-%04d/%s", story, section+1, shot)
}

func savedMotionRepair(work *runState, story string, section int, shot animatedShot, scripts map[string][]string) (*motionPlan, error) {
	// The work directory belongs to a single verified bundle revision.
	work.mu.Lock()
	repair := work.data.Stages[motionPlanKey(story, section, shot.ID)+"/repair"]
	work.mu.Unlock()
	if repair.Status != "complete" || repair.Output == nil || !work.valid(*repair.Output) {
		return nil, nil
	}
	var plan motionPlan
	if err := readJSON(filepath.Join(work.root, repair.Output.Path), &plan); err != nil {
		return nil, err
	}
	if plan.Still || checkMotionPlan(shot, plan, scripts) != nil {
		return nil, nil
	}
	return &plan, nil
}

func planMotion(ctx context.Context, work *runState, e engine, story string, section int, shot animatedShot, scripts map[string][]string, rejected *motionArtworkRejected) (motionPlan, error) {
	reference, err := work.artifact(illustrationPath(story, section, shot.IllustrationID))
	if err != nil {
		return motionPlan{}, err
	}
	key := motionPlanKey(story, section, shot.ID)
	input := map[string]any{"shot": shot, "scripts": scripts}
	direction := missingMotionPrompt + "\n" + reuseMotionBackground
	if rejected != nil {
		key += "/repair"
		input["rejectedLayer"], input["reviewFindings"] = rejected.layer, rejected.findings
		direction += "\nThe previous artwork could not pass review. Simplify or replace the failed part while keeping the same visible story action and approved illustration. Keep approved layers unchanged where possible. If no subject needs removing from the reference, reuse it directly. Artwork briefs must describe a single static plate or a single opening-pose cutout. Put movement and timing only in the pose and anchor fields. Keep the approved framing. Provide visible motion even if the action needs a simpler representation."
	}
	var plan motionPlan
	err = e.worker(ctx, func() error {
		var err error
		promptBinding := missingMotionPrompt
		if rejected != nil {
			promptBinding = direction
		}
		plan, err = checkpoint(ctx, work, key, []any{promptBinding, input, reference}, func() (stepResult[motionPlan], error) {
			var result stepResult[motionPlan]
			data, err := os.ReadFile(filepath.Join(work.root, reference.Path))
			if err != nil {
				return result, err
			}
			image, err := imageForReview(data, 768)
			if err != nil {
				return result, err
			}
			err = e.session(ctx, "motion-director", func(agent agentSession) error {
				prompt := direction
				var invalid error
				for range 3 {
					value, err := ask[motionPlan](ctx, agent, prompt, input, image)
					if err != nil {
						return err
					}
					invalid = checkMotionPlan(shot, value, scripts)
					if rejected != nil && value.Still {
						invalid = fmt.Errorf("the repair must produce visible motion for the planned action")
					}
					if invalid == nil {
						result.Value = value
						return nil
					}
					prompt = direction + "\nCorrect this validation error: " + invalid.Error()
				}
				return invalid
			})
			return result, err
		})
		return err
	})
	return plan, err
}

func checkMotionPlan(shot animatedShot, plan motionPlan, scripts map[string][]string) error {
	if plan.Still {
		if len(plan.Layers) != 0 || strings.TrimSpace(plan.Background) != "" || plan.UseStillAsBackground {
			return fmt.Errorf("a deliberate still has no motion artwork")
		}
		return nil
	}
	if len(plan.Layers) == 0 {
		return fmt.Errorf("provide a subject layer or explicitly decide this is a still")
	}
	for _, layer := range plan.Layers {
		if layer.From == layer.To || max(layer.From.Opacity, layer.To.Opacity) == 0 {
			return fmt.Errorf("the %s layer must have visible motion", layer.ID)
		}
	}
	shot.Background, shot.Layers = plan.Background, plan.Layers
	shot.UseStillAsBackground = plan.UseStillAsBackground
	return validateLayers(shot, scripts)
}

func setJSONField(document map[string]json.RawMessage, key string, value any) error {
	data, err := json.Marshal(value)
	if err == nil {
		document[key] = data
	}
	return err
}

func activateMotionBundle(ctx context.Context, original, work *runState, index verifiedBundle, document map[string]json.RawMessage, revisions, base string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.MkdirAll(revisions, 0700); err != nil {
		return err
	}
	stageDir, err := os.MkdirTemp(revisions, ".animation-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stageDir)
	var files []artifact
	for _, path := range index.paths() {
		relative := filepath.Join("bundle", path)
		if err := linkBundleAsset(filepath.Join(work.root, relative), filepath.Join(stageDir, path)); err != nil {
			return err
		}
		sha, err := fileHash(filepath.Join(stageDir, path))
		if err != nil {
			return err
		}
		files = append(files, artifact{relative, sha})
	}
	data, err := json.Marshal(files)
	if err != nil {
		return err
	}
	if err := setJSONField(document, "animationRevision", digest(data)); err != nil {
		return err
	}
	delete(document, "deferredAnimation")
	if err := setJSONField(document, "stories", index.Stories); err != nil {
		return err
	}
	if err := writeJSON(filepath.Join(stageDir, "index.json"), document); err != nil {
		return err
	}
	sha, err := fileHash(filepath.Join(stageDir, "index.json"))
	if err != nil {
		return err
	}
	indexReceipt := artifact{"bundle/index.json", sha}
	destination := filepath.Join(revisions, sha)
	if err := os.Rename(stageDir, destination); err != nil {
		// The previous process could have stopped after installing these files.
		for _, receipt := range append(slices.Clone(files), indexReceipt) {
			actual, hashErr := fileHash(filepath.Join(destination, bundlePath(receipt.Path)))
			if hashErr != nil || actual != receipt.SHA256 {
				return err
			}
		}
	}
	manifestPath := filepath.Join(original.root, "manifest.json")
	if err := copyInput(manifestPath, filepath.Join(revisions, "prior-"+base+".json")); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	original.data.BundleRevision = sha
	record := original.data.Stages["bundle"]
	record.Output, record.Artifacts = &indexReceipt, files
	original.data.Stages["animation"] = stage{Status: "complete", InputHash: base, Output: &indexReceipt}
	return original.update("bundle", record)
}
