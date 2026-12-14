package main

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestBookRulesAcrossSectionsStoriesAndRestart(t *testing.T) {
	f, _, editor, _ := setupFixture(t, "The cat paused.")
	first := storyPlan{ID: "story-001", Title: "Story One"}
	second := storyPlan{ID: "story-002", Title: "Story Two"}
	source := []sectionSource{{Passages: []string{"The cat paused."}}, {Passages: []string{"The cat left."}}}
	rules := []string{
		"Add flavor descriptors only where the manuscript states a flavor.",
		"Keep character names consistent across editions.",
		"Preserve every spoken number in translation.",
		"Keep recurring sounds consistent with their sources.",
	}
	f.approvalRound = map[string]int{first.Title: 0, second.Title: 0}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	interrupted := false
	var calls []editorialCall
	f.edit = func(ctx context.Context, call editorialCall, out any) (any, error) {
		calls = append(calls, call)
		if call.role == "fixer" && !interrupted {
			interrupted = true
			stop()
			return nil, ctx.Err()
		}
		if call.story != first.Title || call.role != "reviewer" || call.revision != 0 {
			return out, nil
		}
		review := out.(productionReview)
		if call.section == 1 {
			review.BookRules = []string{
				"", "Use concrete details. Preserve the manuscript.", "Should we add a cue?",
				"Keep " + strings.Repeat("字", 160) + ".",
				"  Add   flavor descriptors only where the manuscript states a flavor. ",
				strings.ToLower(rules[0]), rules[1], rules[2], "Omit this fourth new rule.",
			}
		} else {
			review.verdict = verdict{false, []string{"Keep the cat's departure in the second section."}}
			review.BookRules = []string{strings.ToUpper(rules[1]), rules[3]}
		}
		return review, nil
	}
	if _, err := produceMetadata(ctx, f.state, editor, first, source); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected interruption of first fixer, got %v", err)
	}
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	for i, entry := range saved.data.BookRules {
		origin := "story-001/metadata/revision-0/review-0001"
		if i == 3 {
			origin = "story-001/metadata/revision-0/review-0002"
		}
		if i >= len(rules) || entry.Rule != rules[i] || entry.Checkpoint != origin {
			t.Fatalf("wrong rule or provenance: %+v", entry)
		}
	}
	if got := saved.bookRules(); !reflect.DeepEqual(got, rules) {
		t.Fatalf("rules after restart = %v, want %v", got, rules)
	}
	legacyKey := "story-001/metadata/revision-0/draft-0002"
	legacy := saved.data.Stages[legacyKey]
	legacy.RuleContext = nil
	saved.data.Stages[legacyKey] = legacy
	if got := saved.rulesForDraft(legacyKey); len(got) != 0 {
		t.Fatalf("older draft gained rules after it was written: %v", got)
	}
	ctx = context.Background()
	draft, err := produceMetadata(ctx, saved, editor, first, source)
	if err != nil || draft.Revision != 1 {
		t.Fatalf("first story approval after resume = %d, %v", draft.Revision, err)
	}
	draft, err = produceMetadata(ctx, saved, editor, second, source[:1])
	if err != nil || draft.Revision != 0 {
		t.Fatalf("second story approval = %d, %v", draft.Revision, err)
	}
	if _, err := produceMetadata(ctx, saved, editor, first, source); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 11 {
		t.Fatalf("expected 11 editorial calls including the interrupted fixer, got %v", calls)
	}
	ids := map[string]bool{}
	for i, call := range calls {
		if ids[call.agentID] {
			t.Fatalf("session reused for %+v", call)
		}
		ids[call.agentID] = true
		want := []string{}
		if i == 3 {
			want = rules[:3]
		} else if i >= 4 {
			want = rules
		}
		if !reflect.DeepEqual(call.rules, want) {
			t.Errorf("call %d (%s %s section %d) rules = %v, want %v", i, call.story, call.role, call.section, call.rules, want)
		}
		if call.role == "reviewer" {
			if i == 3 {
				want = []string{}
			}
			if !reflect.DeepEqual(call.draftRules, want) {
				t.Errorf("review %d received draft rules %v, want %v", i, call.draftRules, want)
			}
		}
	}
	if calls[3].role != "reviewer" || calls[3].section != 2 || calls[4].role != "fixer" || calls[5].role != "fixer" ||
		calls[9].role != "author" || calls[9].story != second.Title || calls[10].role != "reviewer" {
		t.Fatalf("unexpected order: %+v", calls)
	}
	if calls[1].continuity != "revision-0" || calls[3].continuity != "revision-0" || calls[6].continuity != "revision-0-fix" {
		t.Fatalf("continuity was not passed between independent section sessions: %+v", calls)
	}
}

func TestCarryForwardApprovalWithUnchangedReviewInput(t *testing.T) {
	for _, mode := range []string{"unchanged context", "changed next scene"} {
		t.Run(mode, func(t *testing.T) {
			f, _, editor, _ := setupFixture(t, "The cat paused.")
			story := storyPlan{ID: "story-001", Title: "Story One"}
			source := []sectionSource{{Passages: []string{"The cat paused."}}, {Passages: []string{"The cat left."}}}
			f.approvalRound = map[string]int{story.Title: 0}
			f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
				switch call.role {
				case "fixer":
					draft := out.(sectionMetadata)
					if call.section == 1 {
						draft.Continuity = "revision-0"
					} else if mode == "changed next scene" {
						draft.Scenes = []string{"The cat leaves."}
					}
					return draft, nil
				case "reviewer":
					if call.section == 2 && call.revision == 0 {
						review := out.(productionReview)
						review.verdict = verdict{false, []string{"Preserve the cat's departure."}}
						return review, nil
					}
				}
				return out, nil
			}
			approved, err := produceMetadata(context.Background(), f.state, editor, story, source)
			if err != nil || approved.Revision != 1 {
				t.Fatalf("revision = %d, error = %v", approved.Revision, err)
			}
			first := f.state.data.Stages["story-001/metadata/revision-0/review-0001"]
			second := f.state.data.Stages["story-001/metadata/revision-1/review-0001"]
			if mode == "unchanged context" {
				if f.reviews[story.Title] != 3 || second.InputHash != first.InputHash || len(second.Artifacts) != 1 ||
					second.Artifacts[0] != *first.Output {
					t.Fatalf("missing original approval evidence: reviews = %v, stage = %+v", f.reviews, second)
				}
			} else if f.reviews[story.Title] != 4 || second.InputHash == first.InputHash || len(second.Artifacts) != 0 {
				t.Fatalf("changed context was not independently reviewed: reviews = %v, stage = %+v", f.reviews, second)
			}
		})
	}
}

func TestResumeOldFixLimitAtRoundFour(t *testing.T) {
	f, _, editor, _ := setupFixture(t, "The cat paused.")
	doc := sourceDocument{Text: "The cat paused."}
	story := storyPlan{ID: "story-001", Title: "Story One", Source: span{0, len(doc.Text)}}
	source := []sectionSource{{Passages: []string{doc.Text}}}
	approval := story.ID + "/metadata/approval"
	f.approvalRound = map[string]int{story.Title: 4}
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.revision >= 4 {
			return nil, errors.New("stop after the old limit")
		}
		return out, nil
	}
	approve := func(state *runState) (approvedMetadata, error) {
		return approveStory(context.Background(), state, editor, doc, story, source, "bundle/source.txt", "bundle/production.json")
	}
	if _, err := approve(f.state); err == nil || f.reviews[story.Title] != 4 {
		t.Fatalf("could not build legacy checkpoints: %v", err)
	}
	delete(f.state.data.Stages, story.ID+"/metadata/revision-4/draft-0001")
	legacy := f.state.data.Stages[approval]
	legacy.Error = "metadata rejected after review of the third fix"
	if err := f.state.update(approval, legacy); err != nil {
		t.Fatal(err)
	}
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	var calls []editorialCall
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		calls = append(calls, call)
		return out, nil
	}
	draft, err := approve(saved)
	if err != nil || draft.Revision != 4 || len(calls) != 2 ||
		calls[0].role != "fixer" || calls[0].revision != 4 || calls[1].role != "reviewer" || calls[1].revision != 4 {
		t.Fatalf("resume = revision %d, calls %+v, error %v", draft.Revision, calls, err)
	}
	for name, stage := range f.state.data.Stages {
		if name != approval && !reflect.DeepEqual(saved.data.Stages[name], stage) {
			t.Errorf("resume rewrote legacy checkpoint %s", name)
		}
	}
}

func TestResumeRejectedPlanContinuesFromSavedReview(t *testing.T) {
	f, _, editor, _ := setupFixture(t, "The cat paused.")
	story := storyPlan{ID: "story-001", Title: "Story One"}
	source := []sectionSource{{Passages: []string{"The cat paused."}}}
	f.approvalRound = map[string]int{story.Title: 9}
	ctx := context.Background()
	var rejected *metadataRejection
	if _, err := produceMetadata(ctx, f.state, editor, story, source); !errors.As(err, &rejected) || rejected.revision != 8 {
		t.Fatalf("expected pause after round eight, got %v", err)
	}
	saved, err := loadRun(f.state.root)
	if err != nil {
		t.Fatal(err)
	}
	var calls []editorialCall
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		calls = append(calls, call)
		return out, nil
	}
	draft, err := produceMetadata(ctx, saved, editor, story, source)
	if err != nil || draft.Revision != 9 || len(calls) != 2 ||
		calls[0].role != "fixer" || calls[0].revision != 9 || calls[1].role != "reviewer" || calls[1].revision != 9 {
		t.Fatalf("resume = revision %d, calls %+v, error %v", draft.Revision, calls, err)
	}
	for name, stage := range f.state.data.Stages {
		if !reflect.DeepEqual(saved.data.Stages[name], stage) {
			t.Errorf("resume rewrote checkpoint %s", name)
		}
	}
}

func TestRejectedSectionNeedsFindingEvenWithBookRule(t *testing.T) {
	f, _, editor, _ := setupFixture(t, "The cat paused.")
	f.edit = func(_ context.Context, call editorialCall, out any) (any, error) {
		if call.role == "reviewer" {
			return productionReview{
				verdict{false, []string{}},
				[]string{"Describe a sound only if its source appears in the manuscript."},
			}, nil
		}
		return out, nil
	}
	story := storyPlan{ID: "story-001", Title: "Story One"}
	source := []sectionSource{{Passages: []string{"The cat paused."}}}
	if _, err := produceMetadata(context.Background(), f.state, editor, story, source); err == nil ||
		!strings.Contains(err.Error(), "reject with actionable findings") {
		t.Fatalf("rejection without findings = %v", err)
	}
	review := f.state.data.Stages["story-001/metadata/revision-0/review-0001"]
	if review.Status != "blocked" || review.Output != nil || len(f.state.bookRules()) != 0 {
		t.Fatalf("invalid review contributed evidence or rules: %+v", review)
	}
}

func TestMetadataSessionTimeoutAndStopResumeSameCheckpoint(t *testing.T) {
	for _, mode := range []string{"startup timeout", "retry timeout", "stop"} {
		t.Run(mode, func(t *testing.T) {
			f, _, editor, _ := setupFixture(t, "The cat paused.")
			editor.metadataTimeout = 250 * time.Millisecond
			story := storyPlan{ID: "story-001", Title: "Story One"}
			f.approvalRound = map[string]int{story.Title: 0}
			source := []sectionSource{{Passages: []string{"The cat paused."}}}
			ctx, stop := context.WithCancel(context.Background())
			defer stop()
			status, cause := "blocked", context.DeadlineExceeded
			if mode == "startup timeout" {
				f.startAgent = func(ctx context.Context) error {
					<-ctx.Done()
					return ctx.Err()
				}
			} else {
				var firstDeadline time.Time
				var firstAgent string
				f.edit = func(ctx context.Context, call editorialCall, out any) (any, error) {
					if mode == "stop" {
						stop()
					} else {
						deadline, ok := ctx.Deadline()
						if !ok {
							return nil, errors.New("missing session deadline")
						}
						if firstDeadline.IsZero() {
							firstDeadline, firstAgent = deadline, call.agentID
							draft := out.(sectionMetadata)
							draft.Continuity = ""
							return draft, nil
						}
						if deadline != firstDeadline || call.agentID != firstAgent {
							return nil, errors.New("structural retry reset the session or deadline")
						}
					}
					<-ctx.Done()
					return nil, ctx.Err()
				}
				if mode == "stop" {
					status, cause = "interrupted", context.Canceled
				}
			}
			if _, err := produceMetadata(ctx, f.state, editor, story, source); !errors.Is(err, cause) {
				t.Fatalf("expected %v, got %v", cause, err)
			}
			saved, err := loadRun(f.state.root)
			if err != nil {
				t.Fatal(err)
			}
			key := "story-001/metadata/revision-0/draft-0001"
			stage := saved.data.Stages[key]
			if stage.Status != status || stage.Output != nil || f.active != 0 || f.reviews[story.Title] != 0 ||
				(mode != "stop" && !strings.Contains(stage.Error, "timed out")) {
				t.Fatalf("wrong checkpoint or session cleanup: stage=%+v active=%d reviews=%v", stage, f.active, f.reviews)
			}
			f.startAgent, f.edit = nil, nil
			editor.metadataTimeout = 6 * time.Minute
			approved, err := produceMetadata(context.Background(), saved, editor, story, source)
			if err != nil || approved.Revision != 0 || saved.data.Stages[key].Status != "complete" ||
				f.active != 0 || f.reviews[story.Title] != 1 {
				t.Fatalf("resume = %d, %v, session count %d, reviews %v", approved.Revision, err, f.active, f.reviews)
			}
		})
	}
}
