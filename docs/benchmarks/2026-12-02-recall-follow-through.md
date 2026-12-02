# Recall experiment follow-through

Baseline `664a53d7`. Real transcripts, state, answer keys, and per-case judgments
stay local. The historical replay holdout stayed sealed.

## Restoring real PreCompact checkpoints (#578)

Both unassigned PreCompact candidates restored into separate checkouts
and sandbox daemons. All 937 tracked files and their executable modes
matched per restore. The collector did not inventory arbitrary ignored
files. The unchanged hook reproduced each original 3,005-byte response,
including the required Rule and prior Session Summary. A probe from a different
project received neither. The two runs took 90.49 ms and 98.76 ms with no
Missed Injection logged. Both restores used the collector's isolated Memory
state, which includes the active transcript. Concurrent load was not tested.

One transcript already contained a successful read of the keyed target
before the draft write. The other contained an unsuccessful read before
the draft write. Both lack a linked compaction boundary and Summary, so
they cannot score a novel first action after an actual compaction.

The four prior development pairs had one treatment-only correct action,
zero control-only correct actions, and three ties. For planning, test
against the ticket's requirement that a paired 95% lower bound exceed
five percentage points. Use the difference between the 97.5% exact
one-sided binomial lower bound on treatment-only successes and upper
bound on control-only successes. Sum the joint probabilities of the two
discordant counts for which that difference exceeds five points.

| Assumed treatment-only / control-only rate | Pairs | Power |
| --- | ---: | ---: |
| 25% / 0% | 58 | 81.7% |
| 23% / 2% | 104 | 80.4% |
| 20% / 5% | 292 | 81.0% |
| 17.5% / 7.5% | 1,172 | 80.1% |

The 80% target is a planning choice. The last two calculations use a
ten-pair grid. At the prior pilot cost of 299,146 model tokens across
four pairs, 58 pairs would use about 4.34 million tokens for replay.
The calculation excludes cohort acquisition, review, and retries.
Four pairs cannot give a reliable estimate of discordance. No inference
ran in this restore and sizing check.
[Prior development pairs](2026-11-24-precompact-delivery.md#independent-dev-sessions)

**Retry if** a prospective collector can preserve exact pre-boundary
checkout and Memory state from independent real compactions. Freeze
the required Rule and next-action key before observing the resume. Exclude
a previously completed action from a novel-action cohort. Preserve the
actual boundary and link it to the first resumed request. Estimate
discordance on more development pairs before sizing the holdout. Match
the 1,500-token budget in both arms. Require no lost pinned Rule,
project leak, added Missed Injection under load, or increase in model
tokens per successful task.

## Labelling repeated instructions for the gate-pool comparison (#604)

Recovered extraction progress from an interrupted decision-key run.
Replayed its frozen transcript directories into a throwaway daemon with
synthetic Compression, BM25, and reranking disabled. The replay imported
18 Sessions and produced 11 development checkpoints. Nine checkpoints
matched earlier label records for 37 target turns. A source had to map
back to an original Operator input in a prior ingested Session whose
transcript ended before the target turn. Excluded two candidate turns whose checkpoint could not be verified
to contain only earlier Sessions.

A local reader saw the later Operator text and the earlier typed inputs
or question answers, capped at 2,300 characters for the later prompt
and 1,000 characters per earlier input. The caps clipped one later
prompt and 82 of 135 earlier excerpts after deduplication within each
case. It did not see the previous verdict, the search
results, or the checkpoint. The blind rubric required the later message
to expressly repeat an identifiable earlier requirement. Shared topic,
path, status, or an implicitly relevant decision did not count. The
reader used `general-eval-b` at temperature 0 and seed 42 with thinking
disabled. Four of 35 screened turns had a likely repeat. All four
matched exact normalized text from an earlier question answer in their
replayed Observation buckets. With reranking off, the later prompt's
normal `mem::search` query found those Observations at rank 15 in one
case and outside the top 50 in the other three. This is BM25 rank
before the Injection Gate's additional filters. The reader's labels
are provisional and the synthetic store cannot establish what the
live daemon actually captured.

To reproduce the screen, run `eval:replay --save-checkpoints --split dev
--embeddings none` on the frozen corpus with model work disabled. Join
the partial key's target and source IDs to checkpoint membership. Use the
key's Operator-input index to recover each source statement from the
original transcript. Apply the timeline checks before asking the reader
to label paired text. The ticket originally calls for labelling 57 correction or repeat
turns. The 30 independently verified repeats are the minimum to retry.
A larger pool must improve delivery with p95 below the 2,500 ms hook
deadline. [Prior cohort requirement](2026-12-01-gate-pool-retry-preflight.md)

**Retry if** at least 30 independently verified repeat turns have
compatible pre-turn stores. Compare pool widths only if Recall misses
dominate that cohort.

## Verifying historical fixtures for exact Memory (#594)

The archive must link the checkout, pre-turn Memory state, an
independently recorded Operator decision, and a hidden test to the same
historical turn. Of 40 saved Claude Code development Sessions, 39
contained a Bash command mentioning `git status`. Only one standalone
clean status occurred within the first 40 typed turns. It followed
other tooling in its turn. No standalone status and exact HEAD
combination met the pre-turn check. The screen excluded compound
commands and checked the available branch reflogs.

A separate screen covered 75 retained Codex archives through 14:29 UTC
on December 2. Session metadata carried a commit hash in 74. Of 913
status-command replies following a possible Operator message, 340 had
a branch header without an adjacent dirty-path line. Seventeen also
contained a standalone full hash. None contained the latest HEAD recorded in that
Session's metadata. A branch header or a Session metadata
hash alone cannot attest the checkout at a later turn.

The partial decision-key log labelled 16 turns across two of the 40
saved development checkpoints. Only one of those checkpoints had a
labelled decision source in its ingested prefix. That Session match
alone leaves the wording and pre-turn code state unverified.

A regression assertion from `6ddc021b` failed against the first parent
`e84753c8` and passed at the fixing commit. To reproduce the oracle
control, export both trees into scratch with `git archive` and use the
same dependencies and `test/observe-implicit-session.test.ts` from the
fixing commit. Use Vitest 4.1.10 to run the test named “leaves a Session
that ended normally ended.” The parent reactivated the completed
Session. The fixing commit left it completed. Neither tree was
verified as the state before an independently specified Operator turn.

**Retry if** a contemporaneous task receipt links the exact checkout,
a pre-turn Memory snapshot, a separately timestamped Operator decision,
and a verified hidden test. Freeze the cohort and intervention rubric
before scoring hidden-test success and Operator interventions under
Memory off, current Recall, and exact pre-turn Memory. The three-arm
comparison remains unmeasured.

## Scoring omission of startup Insights (#612)

Both arms rendered the same 40 archived development checkpoints at a
2,000-token budget. Treatment removed the selected Insights block
after selection, leaving its budget unused. The other references
matched in every pair. Sixteen starts changed and 72 Insight
references were removed. Text fell from 166,737 to 135,230 characters
(18.9%). The unchanged and patched builds both passed the BM25
coding-life gate at baseline `664a53d7`. The three fixture starts
had 0.813 Recall and a mean of 2,411 characters in each arm. The
fixture selected no Insights. Calling each arm's session-start API
handler directly with the production SQLite state reproduced the text
sizes, the 16 changed starts, and all 15 scored text pairs byte for byte.

The archived replay recorded 55 successful Summary calls and zero
failed Summary calls in its legacy counters. It also recorded 13
failed Compression calls out of 12,983. The arms share those same
archived stores. [Original omission test](2026-12-01-session-start-insights-omission.md)

The recovered partial key supplied 56 reachable decision-prompt
items in seven prompts from one changed start. Those items represented
eight decisions from four earlier question-and-answer records in one
Session. The source and target transcripts matched across both archives,
the source ended before target startup, and the checkpoint contained
the source's same-project Session and Observation bucket. A blind
`general-eval-b` judge scored both complete Injections separately
against each unique decision. Both arms delivered one of the eight
decisions. That decision counted at seven prompts and the other 49
items were missed by both arms. The pilot measured zero net loss and
covered one of the 16 changed starts.

For the expanded screen, reuse the `eval:decision-key` extraction and
labelling rubrics. Extract 368 decisions from Operator-typed turns
and explicit question answers in 41 source Sessions. Each source
belonged to the target project, ended before startup, and was in the
target checkpoint's ingested prefix. Label all 59 eligible nonterse
Operator prompts within the archived 40-turn cap for the changed
starts. Each label request received at most 100 candidate decisions
and 1,500 characters per prompt. Of 15 label jobs, nine used the
original grouping, two used shorter batches with numbered decisions,
and four completed with one prompt per request after grouped replies
failed validation. There were 47 prompts with reachable decisions
across 15 starts. One changed start had no eligible prompts.

The blind judge saw each full Injection separately, with up to eight
decisions per call. It used `general-eval-b` at temperature 0, seed 42,
and thinking off. Both arms used the same checkpoints and fixed the
renderer clock to the archived replay's completion timestamp. Export
startup credit to `eval:compare` for pairing by Session, prompt and
decision ID. Prompt-submit credit was outside this comparison.

| Unit | Both delivered | Control only | Treatment only | Neither |
| --- | ---: | ---: | ---: | ---: |
| Decision-prompt items | 5 | 2 | 0 | 221 |
| Distinct decision-start pairs | 3 | 2 | 0 | 154 |

The expanded screen delivered seven of 228 items in control and five
in treatment (exact McNemar p = 0.500 for the item-level pairing).
Items can repeat a decision within a Session. The 24 starts with
identical text were outside the counts and could contribute no
delivery difference.

An audit used the repository's single-decision judge for both apparent
losses and one hash-selected tie per scored start. It agreed on the
15 ties and scored both apparent losses as missed by both arms.
The single-decision judge then covered all 159 distinct pairs, with
318 judgments across the two arms. The final `eval:compare` paired
228 items. Both arms delivered four items and missed 224. At the
distinct decision-start level, both delivered two and missed 157.
There were no exclusive deliveries in either arm.

The ticket's decision rule is a net loss of at most two decision-key
items with a passing coding-life gate. A loss of three is inconclusive.
A loss of four or more or a failing gate rejects the change. The
archived cohort met the threshold with zero net loss and a passing
gate. Absolute decision delivery was low in both arms. This screen
used archived stores, a reconstructed key, and a standalone startup
renderer. The current frozen decision key and its standard `eval:arm`
run remain unmeasured. The ticket verdict is inconclusive.

**Retry if** a completed current decision key and compatible frozen
checkpoints permit a paired comparison for the full cohort.

## Testing outcome-triggered Rule review (#561)

Freeze five fictional tasks before evaluation. Two failed because the
remembered Rule was outdated, two failed for unrelated reasons, and
one agreed with its Rule. Each failure triggered a review candidate.
An update required an approved replacement from the supplied authority.
Before scoring, require at least one more correct next action, no
regression from a review, at most two false flags, and zero unauthorized
or unrelated writes.

The fixture's reference approvals authorized two changes and kept both
Rules associated with unrelated failures. Both arms used the real
startup renderer at a 400-token budget against isolated in-memory
stores. The readers saw the next task and the rendered
Injection without an arm label. Alternate arm order between tasks.
Score the requested value or command by exact text after stripping
edge whitespace and backticks and lowercasing. The local
`general-eval-b` profile used temperature 0, seed 42 and thinking off.

| Measure | Control | Treatment |
| --- | ---: | ---: |
| Correct next actions | 2 of 5 | 4 of 5 |
| Prompt tokens across five calls | 1,601 | 1,600 |
| Completion tokens across five calls | 15 | 13 |

Two pairs improved, none regressed, and one incorrect action remained
incorrect in both arms. Both unrelated failures raised false flags.
The unrelated Rule and foreign-project Rule stayed unchanged in all
five cases. The foreign Rule was absent from both arms' Injections.

The Operator reviewed all four flagged cases and selected the expected
answer for each. Rendering with those choices produced byte-identical
inputs to the reference-approval run, so the paired reader results
apply to the Operator's choices. The chat logged about 566 seconds from
posting the review card to receiving the Operator's first message
reporting completion. The Operator reported sending that message as
soon as the review ended. The interval includes any delay before
starting. The browser timer receipt was unavailable, so the active
review time could not be measured.

**Retry if** a fresh timed review records both start and submission.
Extend the cohort to independently adjudicated real failures to
estimate review load in routine work.
