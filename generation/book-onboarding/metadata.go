package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
)

const sectionLimit = 5400
const passageLimit = 900
const maxMetadataFixRounds = 8

type anchor struct {
	Passage    int    `json:"passage"`
	Phrase     string `json:"phrase"`
	Occurrence int    `json:"occurrence"`
}

type languageAnchors struct {
	Language string `json:"language"`
	Start    anchor `json:"start"`
	End      anchor `json:"end"`
}

type cue struct {
	ID         string            `json:"id"`
	Kind       string            `json:"kind"`
	Brief      string            `json:"brief"`
	Evidence   anchor            `json:"evidence"`
	Mode       string            `json:"mode"`
	DurationMs int               `json:"durationMs"`
	GainDB     float64           `json:"gainDb"`
	Anchors    []languageAnchors `json:"anchors"`
	SceneID    string            `json:"sceneId"`
	FadeInMs   *int              `json:"fadeInMs"`
	FadeOutMs  *int              `json:"fadeOutMs"`
	Score      *scoreBrief       `json:"scoreBrief,omitempty"`
}

type illustration struct {
	ID            string `json:"id"`
	Brief         string `json:"brief"`
	UseReferences bool   `json:"useReferences"`
}

type edition struct {
	Language string   `json:"language"`
	Passages []string `json:"passages"`
}

type delivery struct {
	Language string `json:"language"`
	Persona  string `json:"persona"`
	Notes    string `json:"notes"`
}

type sectionMetadata struct {
	Continuity       string            `json:"continuity"`
	Scenes           []string          `json:"scenes"`
	ProductionScenes []productionScene `json:"productionScenes"`
	PerformanceCues  []performanceCue  `json:"performanceCues"`
	Illustrations    []illustration    `json:"illustrations"`
	Animation        []animatedShot    `json:"animation,omitempty"`
	Cues             []cue             `json:"cues"`
	Editions         []edition         `json:"editions"`
	Delivery         []delivery        `json:"delivery"`
}

type verdict struct {
	Approved bool     `json:"approved"`
	Findings []string `json:"findings"`
}

type productionReview struct {
	verdict
	BookRules []string `json:"bookRules"`
}

type metadataRejection struct {
	findings []string
	revision int
}

func (r *metadataRejection) Error() string {
	return fmt.Sprintf("Production plan still needs changes after %d fix rounds. Resume the run to continue from the latest review.", r.revision)
}

type sectionSource struct {
	Source     sourcePart   `json:"source"`
	Provenance []sourcePart `json:"provenance"`
	Passages   []string     `json:"passages"`
}

type approvedMetadata struct {
	Revision int               `json:"revision"`
	Story    storyPlan         `json:"story"`
	Sections []sectionMetadata `json:"sections"`
}

func splitSections(doc sourceDocument, story storyPlan, maxBytes, maxPassageBytes int) []sectionSource {
	var parts []sectionSource
	for _, chapter := range story.Sections {
		for _, section := range splitSpans(doc.Text[chapter.Start:chapter.End], chapter.Start, maxBytes) {
			var passages []string
			for _, passage := range splitSpans(doc.Text[section.Start:section.End], section.Start, maxPassageBytes) {
				if text := strings.TrimSpace(doc.Text[passage.Start:passage.End]); text != "" {
					passages = append(passages, text)
				}
			}
			if len(passages) > 0 {
				parts = append(parts, sectionSource{sourcePart{section, chapter.Location}, intersect(doc.Parts, section), passages})
			}
		}
	}
	return parts
}

func translations(config configuration) []string {
	result := []string{}
	seen := map[string]bool{config.SourceLanguage: true}
	for _, pair := range config.Narrations {
		if !seen[pair.Language] {
			result = append(result, pair.Language)
			seen[pair.Language] = true
		}
	}
	return result
}

func targetLanguages(config configuration) map[string]bool {
	out := map[string]bool{}
	for _, pair := range config.Narrations {
		out[pair.Language] = true
	}
	return out
}

func scripts(config configuration, source sectionSource, revision sectionMetadata) map[string][]string {
	result := map[string][]string{config.SourceLanguage: source.Passages}
	for _, ed := range revision.Editions {
		result[ed.Language] = ed.Passages
	}
	return result
}

// Locate an exact phrase occurrence. Overlapping matches are counted once per
// distinct starting byte. A zero occurrence is permitted only for a unique phrase.
func locateAnchor(passages []string, a anchor) (span, error) {
	if a.Passage < 1 || a.Passage > len(passages) || strings.TrimSpace(a.Phrase) == "" || a.Occurrence < 0 {
		return span{}, fmt.Errorf("invalid passage, phrase or occurrence")
	}
	text := passages[a.Passage-1]
	matches := 0
	region := span{}
	for i := 0; i < len(text); {
		at := strings.Index(text[i:], a.Phrase)
		if at < 0 {
			break
		}
		start := i + at
		matches++
		if a.Occurrence == 0 && matches > 1 {
			return span{}, fmt.Errorf("phrase occurs multiple times; choose its occurrence explicitly")
		}
		if a.Occurrence == matches {
			return span{start, start + len(a.Phrase)}, nil
		}
		region = span{start, start + len(a.Phrase)}
		i = start + 1
	}
	if matches == 1 && a.Occurrence == 0 {
		return region, nil
	}
	return span{}, fmt.Errorf("phrase occurrence is absent from passage %d", a.Passage)
}

func isEmptyAnchor(a anchor) bool { return a == (anchor{}) }

func validateSection(config configuration, source sectionSource, metadata sectionMetadata) error {
	if strings.TrimSpace(metadata.Continuity) == "" || len(metadata.Continuity) > 4200 {
		return fmt.Errorf("continuity must contain 1–4200 UTF-8 bytes")
	}
	if len(metadata.Scenes) == 0 {
		return fmt.Errorf("provide scene and character continuity for the section")
	}
	for _, scene := range metadata.Scenes {
		if strings.TrimSpace(scene) == "" {
			return fmt.Errorf("scene continuity contains an empty entry")
		}
	}
	if len(metadata.Illustrations) == 0 || len(metadata.Illustrations) > 6 || len(metadata.Cues) > 16 {
		return fmt.Errorf("provide one to six illustration briefs and at most sixteen cues")
	}
	seen := map[string]bool{}
	for _, im := range metadata.Illustrations {
		if !slug.MatchString(im.ID) || seen[im.ID] || strings.TrimSpace(im.Brief) == "" {
			return fmt.Errorf("illustrations require distinct slug IDs and a brief")
		}
		seen[im.ID] = true
	}
	required := map[string]bool{}
	for _, lang := range translations(config) {
		required[lang] = true
	}
	for _, ed := range metadata.Editions {
		if !required[ed.Language] || len(ed.Passages) != len(source.Passages) {
			return fmt.Errorf("translation %q must occur once and match the source passage count", ed.Language)
		}
		delete(required, ed.Language)
		for n, text := range ed.Passages {
			if strings.TrimSpace(text) == "" || len(text) > 3000 {
				return fmt.Errorf("invalid script for %s passage %d", ed.Language, n+1)
			}
		}
	}
	if len(required) != 0 {
		return fmt.Errorf("a configured translation is missing")
	}
	pairs := map[string]bool{}
	for _, pair := range config.Narrations {
		pairs[pair.key()] = true
	}
	for _, voice := range metadata.Delivery {
		key := voice.Language + "/" + voice.Persona
		if !pairs[key] || strings.TrimSpace(voice.Notes) == "" {
			return fmt.Errorf("invalid or duplicate delivery notes for %s", key)
		}
		delete(pairs, key)
	}
	if len(pairs) > 0 {
		return fmt.Errorf("a configured language and persona pair is missing delivery notes")
	}
	allScripts := scripts(config, source, metadata)
	if config.AnimatedScenes {
		if err := validateAnimation(config, source, metadata.Animation, seen, allScripts); err != nil {
			return err
		}
	} else if len(metadata.Animation) != 0 {
		return fmt.Errorf("animation is disabled for this run")
	}
	illustrations := seen
	seen = map[string]bool{}
	for _, effect := range metadata.Cues {
		if !slug.MatchString(effect.ID) || seen[effect.ID] || strings.TrimSpace(effect.Brief) == "" || effect.GainDB < -60 || effect.GainDB > 0 {
			return fmt.Errorf("cues require distinct slug IDs, a brief and gain from -60 to 0 dB")
		}
		seen[effect.ID] = true
		if (effect.Kind != "music" && effect.Kind != "sound") || (effect.Mode != "loop" && effect.Mode != "one-shot") {
			return fmt.Errorf("cue %s has an invalid kind or mode", effect.ID)
		}
		for _, fade := range []*int{effect.FadeInMs, effect.FadeOutMs} {
			if fade != nil && (*fade < 0 || *fade > 30_000) {
				return fmt.Errorf("cue %s has an invalid fade", effect.ID)
			}
		}
		if _, err := locateAnchor(source.Passages, effect.Evidence); err != nil {
			return fmt.Errorf("cue %s evidence: %w", effect.ID, err)
		}
		if (effect.Mode == "one-shot" && (effect.DurationMs < 50 || effect.DurationMs > 30_000)) ||
			(effect.Mode == "loop" && effect.DurationMs != 0) {
			return fmt.Errorf("cue %s has invalid duration for %s", effect.ID, effect.Mode)
		}
		left := targetLanguages(config)
		for _, a := range effect.Anchors {
			if !left[a.Language] {
				return fmt.Errorf("cue %s has unexpected or duplicate %s anchors", effect.ID, a.Language)
			}
			delete(left, a.Language)
			passages := allScripts[a.Language]
			start, err := locateAnchor(passages, a.Start)
			if err != nil {
				return fmt.Errorf("cue %s %s start: %w", effect.ID, a.Language, err)
			}
			if effect.Mode == "one-shot" {
				if !isEmptyAnchor(a.End) {
					return fmt.Errorf("one-shot cue %s must use an empty end anchor", effect.ID)
				}
				continue
			}
			end, err := locateAnchor(passages, a.End)
			if err != nil {
				return fmt.Errorf("cue %s %s end: %w", effect.ID, a.Language, err)
			}
			if a.End.Passage < a.Start.Passage || (a.End.Passage == a.Start.Passage && end.End <= start.Start) {
				return fmt.Errorf("cue %s ends before it starts", effect.ID)
			}
		}
		if len(left) != 0 {
			return fmt.Errorf("cue %s is missing timed anchors for a narration language", effect.ID)
		}
	}
	return validateProductionPlan(metadata, allScripts, illustrations)
}

const authorPrompt = `Prepare production metadata for this bounded section. The cumulative continuity field must carry forward important character appearances, settings, recurring objects and established story facts from the incoming continuity in at most 4200 UTF-8 bytes. Describe the scenes. Prepare one to three concrete, consistent illustration briefs. Set useReferences when the supplied approved visual references apply. Use distinct lowercase slug IDs within each list. For an environmental sound or instrumental music cue, cite exact evidence in the source. Include only events actually heard or textures and music the story supports. Use silence when appropriate. A short event is a one-shot (durationMs 50–30000, empty end anchor with passage 0, phrase "", occurrence 0). A bed is a loop (durationMs 0, end anchor). Give exact start/end spoken wording in each configured narration language. All passage numbers are 1-based within this section. Occurrence 0 means unique, or specify the 1-based occurrence if repeated. Start at phrase onset and end at phrase finish. A loop may span multiple passages within this section. Gain is in dB from -60 to 0, intended under voice. Use exact source passages for the source-language anchors. Supply a faithful spoken translation for each requested translation language and exactly one translated passage per source passage in the same order, preserving all details and dialogue without adding commentary. Spell out spoken numbers in translations. Do not return an edition for the original language. Provide delivery notes for each configured language and persona. Never alter the source-language script.`

const reviewPrompt = `Review the production metadata against every source passage, prior continuity when provided, and the supplied bookRules. Check every spoken translation for omissions, additions, meaning changes and delivery problems. Check structured scene ranges, exact phrase cues, planned entrances and fades, deliberate silence, recurring score motifs, performance directions, cumulative continuity, illustrations and cues for contradictions, missing details needed to produce this story or maintain continuity, fabricated or premature events, and poor cue placement. Scene summaries and continuity records can condense details that the scripts already preserve and that production does not depend on. The first section has no incoming continuity. Other sections will be reviewed separately. On a revision, verify that the previous findings were addressed and check for new defects. Report all specific changes required for this section in this review. Approve if there are no findings. Separately, suggest up to three new bookRules that agents can apply to future work across the book. An approved section can still add bookRules. If this section needs a change, always report a finding even if you also suggest a rule. Write each rule as one actionable sentence of at most 160 characters. Use an imperative with an observable result, for example "Add flavor descriptors only where the manuscript states a flavor." Return an empty bookRules array if none are needed.`

func metadataCheckpoint[T any](ctx context.Context, s *runState, e engine, name, role string, input map[string]any, work func(context.Context, agentSession) (stepResult[T], error)) (T, error) {
	return checkpoint(ctx, s, name, input, func() (stepResult[T], error) {
		var out stepResult[T]
		err := e.worker(ctx, func() (err error) {
			sessionCtx, cancel := context.WithTimeout(ctx, e.metadataTimeout)
			defer cancel()
			// Rules apply when work starts. Keep the original checkpoint binding
			// so new rules do not invalidate completed work, including older runs.
			rules := s.bookRules()
			input["bookRules"] = rules
			agent, err := e.start(sessionCtx, role)
			if err == nil {
				defer func() { err = errors.Join(err, agent.Close()) }()
				out, err = work(sessionCtx, agent)
				out.RuleContext = &rules
			}
			if errors.Is(sessionCtx.Err(), context.DeadlineExceeded) {
				return fmt.Errorf("Production plan %s timed out after %s. Resume run to retry this checkpoint (%w)", role, e.metadataTimeout, sessionCtx.Err())
			}
			return errors.Join(err, sessionCtx.Err())
		})
		return out, err
	})
}

func reuseApprovedReview(ctx context.Context, s *runState, name, previous string, input map[string]any) (bool, error) {
	data, err := json.Marshal(input)
	if err != nil {
		return false, err
	}
	s.mu.Lock()
	current, prior := s.data.Stages[name], s.data.Stages[previous]
	s.mu.Unlock()
	if current.Status != "" || prior.Status != "complete" || prior.InputHash != digest(data) || prior.Output == nil || !s.valid(*prior.Output) {
		return false, nil
	}
	var result verdict
	if err := readJSON(filepath.Join(s.root, prior.Output.Path), &result); err != nil {
		return false, err
	}
	if !result.Approved || ensureReview(result) != nil {
		return false, nil
	}
	evidence := *prior.Output
	if len(prior.Artifacts) > 0 {
		// A carried-forward review keeps the original independent verdict.
		evidence = prior.Artifacts[0]
		if !s.valid(evidence) {
			return false, nil
		}
	}
	_, err = checkpoint(ctx, s, name, input, func() (stepResult[verdict], error) {
		return stepResult[verdict]{Value: result, Paths: []string{evidence.Path}, RuleContext: prior.RuleContext}, nil
	})
	return err == nil, err
}

func produceMetadata(ctx context.Context, s *runState, e engine, story storyPlan, source []sectionSource) (approvedMetadata, error) {
	config := s.data.Config
	var current []sectionMetadata
	reviews := make([]verdict, len(source))
	for revision := 0; ; revision++ {
		prefix := metadataRevisionPrefix(config, story.ID, revision)
		role := "author"
		if revision > 0 {
			role = "fixer"
		}
		if config.AnimatedScenes {
			role = "animation-" + role
		}
		continuity := ""
		var motifs []string
		draft := make([]sectionMetadata, len(source))
		for i := range source {
			input := map[string]any{"story": story.Title, "sectionNumber": i + 1, "sectionCount": len(source),
				"source": source[i], "sourceLanguage": config.SourceLanguage, "translationLanguages": translations(config),
				"narrations": config.Narrations, "previousContinuity": continuity, "previousMotifs": motifs, "availableReferences": s.data.Refs, "scenePlanning": 1}
			prompt := authorPrompt + "\n" + productionPrompt + "\nApply the supplied bookRules to this section."
			if config.AnimatedScenes {
				prompt += "\n" + animationPrompt + "\n" + reuseMotionBackground
			}
			if revision > 0 {
				input["priorSection"] = current[i]
				input["review"] = reviews[i]
				prompt += "\nUse priorSection as the base. Make the smallest edits that resolve all review findings and preserve continuity with adjacent sections. Copy unrelated fields and translated passages verbatim. If an edit changes an anchored phrase, update the affected anchor to match."
				if i+1 < len(source) {
					input["nextSectionScenes"] = current[i+1].Scenes
				}
			}
			out, err := metadataCheckpoint(ctx, s, e, fmt.Sprintf("%s/draft-%04d", prefix, i+1), role, input, func(ctx context.Context, agent agentSession) (stepResult[sectionMetadata], error) {
				var out stepResult[sectionMetadata]
				var err error
				for range 2 {
					out.Value, err = ask[sectionMetadata](ctx, agent, prompt, input)
					if err != nil {
						return out, err
					}
					if err = validateSection(config, source[i], out.Value); err == nil {
						if len(out.Value.ProductionScenes) != 0 {
							return out, nil
						}
						err = fmt.Errorf("provide at least one structured production scene")
					}
					prompt += "\nCorrect this structural problem in the prior response: " + err.Error()
				}
				return out, err
			})
			if err != nil {
				return approvedMetadata{}, err
			}
			continuity = out.Continuity
			for _, scene := range out.ProductionScenes {
				if scene.Score != nil && !slices.Contains(motifs, scene.Score.Motif) {
					motifs = append(motifs, scene.Score.Motif)
				}
			}
			draft[i] = out
		}
		current = draft
		var remaining []string
		approved := true
		reviewed := false
		for i := range source {
			input := map[string]any{"story": story.Title, "sectionNumber": i + 1, "sourceLanguage": config.SourceLanguage,
				"source": source[i], "candidate": current[i], "narrations": config.Narrations}
			if i > 0 {
				input["previousContinuity"] = current[i-1].Continuity
				input["previousScenes"] = current[i-1].Scenes
			}
			if i+1 < len(source) {
				input["nextScenes"] = current[i+1].Scenes
			}
			key := fmt.Sprintf("%s/review-%04d", prefix, i+1)
			if revision > 0 && reviews[i].Approved {
				prior := fmt.Sprintf("%s/review-%04d", metadataRevisionPrefix(config, story.ID, revision-1), i+1)
				reused, err := reuseApprovedReview(ctx, s, key, prior, input)
				if err != nil {
					return approvedMetadata{}, err
				}
				if reused {
					continue
				}
			}
			review, err := metadataCheckpoint(ctx, s, e, key, "production-reviewer", input, func(ctx context.Context, agent agentSession) (stepResult[verdict], error) {
				reviewed = true
				// Pass review context only to fresh sessions so old checkpoints retain their binding.
				input["sectionCount"] = len(source)
				input["previousFindings"] = reviews[i].Findings
				input["draftBookRules"] = s.rulesForDraft(fmt.Sprintf("%s/draft-%04d", prefix, i+1))
				prompt := reviewPrompt + "\nUse draftBookRules as the editorial conventions supplied to this draft. Newer bookRules can guide later drafts. When a newer rule points to a problem with this draft, substantiate the finding with the source, established continuity, or a production requirement."
				if config.AnimatedScenes {
					prompt += "\nCheck that each animated shot depicts the same supported action in every language while its exact anchors are spoken. Check the actual staging described in the shot. A shot may hold a still setup until the spoken action starts. Its illustration is a design reference, and the shot brief can specify what is visible in its own opening. Flag unsupported or premature motion and contradictions with synchronized cues."
				}
				result, err := ask[productionReview](ctx, agent, prompt, input)
				if err == nil {
					err = ensureReview(result.verdict)
				}
				return stepResult[verdict]{Value: result.verdict, Findings: result.Findings, BookRules: result.BookRules}, err
			})
			if err != nil {
				return approvedMetadata{}, err
			}
			reviews[i] = review
			approved = approved && review.Approved
			for _, finding := range review.Findings {
				remaining = append(remaining, fmt.Sprintf("Section %d · %s", i+1, finding))
			}
		}
		if approved {
			return approvedMetadata{Revision: revision, Story: story, Sections: current}, nil
		}
		// Stop at a newly reviewed boundary. On resume, verified reviews at
		// earlier boundaries are replayed from disk and the next round can start.
		if reviewed && revision > 0 && revision%maxMetadataFixRounds == 0 {
			return approvedMetadata{}, &metadataRejection{findings: remaining, revision: revision}
		}
	}
}
