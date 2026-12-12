package main

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"
)

type transition struct {
	Offset int    `json:"offset"`
	Anchor string `json:"anchor"`
	Kind   string `json:"kind"`
	Title  string `json:"title"`
}

type proposals struct {
	Boundaries []transition `json:"boundaries"`
}

type storyPlan struct {
	ID       string       `json:"id"`
	Title    string       `json:"title"`
	Source   span         `json:"source"`
	Sections []sourcePart `json:"sections"`
}

type sourceMap struct {
	Parts   []sourcePart `json:"parts"`
	Chunks  []span       `json:"chunks"`
	Matter  []sourcePart `json:"frontAndBackMatter"`
	Stories []storyPlan  `json:"stories"`
}

const boundaryInstructions = `Identify structural transitions. "front" starts title/dedication/TOC/preface matter outside the story, "back" starts appendices/credits, "story" starts a distinct work (including its title), and "section" is a named or separated section within the same work. A continuous novel, even across numbered or titled chapters, is one story. An anthology has a story transition for each independent work. Leave an excerpt that begins mid-story without a new transition. Include only transitions supported by text. For each transition supply an approximate zero-based UTF-8 byte offset within this excerpt and an exact verbatim anchor beginning at the boundary. Choose a distinctive anchor on one line or across lines. Use an empty title only if untitled. Use [] when no transitions are needed.`

func locateTransitions(text string, base int, result proposals) ([]transition, error) {
	for i, boundary := range result.Boundaries {
		if strings.TrimSpace(boundary.Anchor) == "" || len(boundary.Anchor) > 1000 || boundary.Offset < 0 || boundary.Offset >= len(text) {
			return nil, fmt.Errorf("invalid source anchor %d", i+1)
		}
		if !strings.HasPrefix(text[boundary.Offset:], boundary.Anchor) {
			first := strings.Index(text, boundary.Anchor)
			if first < 0 || strings.LastIndex(text, boundary.Anchor) != first {
				return nil, fmt.Errorf("source anchor %d is missing or ambiguous; provide an exact offset for repeated anchors", i+1)
			}
			boundary.Offset = first
		}
		boundary.Offset += base
		result.Boundaries[i] = boundary
	}
	sort.Slice(result.Boundaries, func(i, j int) bool { return result.Boundaries[i].Offset < result.Boundaries[j].Offset })
	for i := 1; i < len(result.Boundaries); i++ {
		if result.Boundaries[i-1].Offset == result.Boundaries[i].Offset {
			return nil, fmt.Errorf("multiple boundary classifications at source byte %d", result.Boundaries[i].Offset)
		}
	}
	return result.Boundaries, nil
}

func each[T any](items []T, work func(int, T) error) error {
	var group sync.WaitGroup
	failures := make([]error, len(items))
	for i, item := range items {
		group.Add(1)
		go func() {
			defer group.Done()
			failures[i] = work(i, item)
		}()
	}
	group.Wait()
	return errors.Join(failures...)
}

func boundaryStage(ctx context.Context, s *runState, e engine, stageName, role, prompt string, region span, excerpt string, input any) ([]transition, error) {
	var result []transition
	err := e.worker(ctx, func() error {
		var err error
		result, err = checkpoint(ctx, s, stageName, input, func() (stepResult[[]transition], error) {
			var out stepResult[[]transition]
			err := e.session(ctx, role, func(agent agentSession) error {
				hint := prompt
				for range 2 {
					reply, err := ask[proposals](ctx, agent, hint, input)
					if err != nil {
						return err
					}
					out.Value, err = locateTransitions(excerpt, region.Start, reply)
					if err == nil {
						return nil
					}
					hint = prompt + "\nCorrect this invalid prior response: " + err.Error()
				}
				return fmt.Errorf("could not verify boundary anchors")
			})
			return out, err
		})
		return err
	})
	return result, err
}

func planStories(ctx context.Context, s *runState, e engine, doc sourceDocument) (sourceMap, error) {
	chunks := splitSpans(doc.Text, 0, chunkLimit)
	byChunk := make([][]transition, len(chunks))
	if err := each(chunks, func(i int, region span) error {
		excerpt := doc.Text[region.Start:region.End]
		input := map[string]any{"sourceLanguage": s.data.Config.SourceLanguage, "excerpt": excerpt,
			"chunkNumber": i + 1, "totalChunks": len(chunks), "provenance": intersect(doc.Parts, region)}
		value, err := boundaryStage(ctx, s, e, fmt.Sprintf("read/chunk-%04d", i+1), "reader", boundaryInstructions, region, excerpt, input)
		byChunk[i] = value
		return err
	}); err != nil {
		return sourceMap{}, err
	}
	var all []transition
	for _, result := range byChunk {
		all = append(all, result...)
	}
	seams := make([][]transition, len(chunks)-1)
	windows := make([]span, len(seams))
	if err := each(chunks[1:], func(i int, right span) error {
		cut := right.Start
		radius := 3200
		if i > 0 {
			radius = min(radius, (cut-chunks[i].Start)/2)
		}
		if i+2 < len(chunks) {
			radius = min(radius, (right.End-cut)/2)
		}
		window := span{max(0, cut-radius), min(len(doc.Text), cut+radius)}
		for !utf8.RuneStart(doc.Text[window.Start]) {
			window.Start++
		}
		for window.End < len(doc.Text) && !utf8.RuneStart(doc.Text[window.End]) {
			window.End--
		}
		var local []transition
		for _, candidate := range append(append([]transition{}, byChunk[i]...), byChunk[i+1]...) {
			if candidate.Offset >= window.Start && candidate.Offset < window.End {
				candidate.Offset -= window.Start
				local = append(local, candidate)
			}
		}
		excerpt := doc.Text[window.Start:window.End]
		const seamPrompt = `Reconcile the reader proposals at this seam using both sides of the excerpt. Return the complete replacement for proposals within this excerpt. Pay special attention to whether the right side continues the same work. Preserve real headings and boundaries; remove chunk artifacts. The seam itself is not a story boundary without evidence.`
		input := map[string]any{"sourceLanguage": s.data.Config.SourceLanguage, "excerpt": excerpt, "seamByte": cut - window.Start, "readerProposals": local}
		value, err := boundaryStage(ctx, s, e, fmt.Sprintf("read/seam-%04d", i+1), "seam", seamPrompt+"\n"+boundaryInstructions, window, excerpt, input)
		windows[i], seams[i] = window, value
		return err
	}); err != nil {
		return sourceMap{}, err
	}
	untouched := make([]transition, 0, len(all))
	for _, boundary := range all {
		i := sort.Search(len(windows), func(i int) bool { return windows[i].End > boundary.Offset })
		if i == len(windows) || windows[i].Start > boundary.Offset {
			untouched = append(untouched, boundary)
		}
	}
	for _, seam := range seams {
		untouched = append(untouched, seam...)
	}
	sort.Slice(untouched, func(i, j int) bool { return untouched[i].Offset < untouched[j].Offset })
	return buildSourceMap(doc, chunks, untouched, s.data.Config.BookID)
}

func intersect(parts []sourcePart, region span) []sourcePart {
	var result []sourcePart
	for _, part := range parts {
		if part.Start < region.End && region.Start < part.End {
			result = append(result, sourcePart{span{max(part.Start, region.Start), min(part.End, region.End)}, part.Location})
		}
	}
	return result
}

func buildSourceMap(doc sourceDocument, chunks []span, boundaries []transition, title string) (sourceMap, error) {
	result := sourceMap{Parts: doc.Parts, Chunks: chunks}
	current := transition{Kind: "story", Title: title}
	var active *storyPlan
	add := func(end int) {
		if strings.TrimSpace(doc.Text[current.Offset:end]) == "" {
			return
		}
		region := span{current.Offset, end}
		if current.Kind == "front" || current.Kind == "back" {
			result.Matter = append(result.Matter, sourcePart{region, current.Kind + " " + current.Title})
			return
		}
		if active == nil {
			name := current.Title
			if name == "" {
				name = fmt.Sprintf("Story %d", len(result.Stories)+1)
			}
			result.Stories = append(result.Stories, storyPlan{ID: fmt.Sprintf("story-%03d", len(result.Stories)+1), Title: name, Source: region})
			active = &result.Stories[len(result.Stories)-1]
		}
		active.Source.End = end
		active.Sections = append(active.Sections, sourcePart{region, current.Title})
	}
	for _, next := range boundaries {
		add(next.Offset)
		if next.Kind != "section" {
			active = nil
		} else if (current.Kind == "front" || current.Kind == "back") && active == nil {
			return sourceMap{}, fmt.Errorf("section at byte %d follows %s matter without a story boundary", next.Offset, current.Kind)
		}
		current = next
	}
	add(len(doc.Text))
	if len(result.Stories) == 0 {
		return sourceMap{}, fmt.Errorf("readers found no stories")
	}
	return result, nil
}
