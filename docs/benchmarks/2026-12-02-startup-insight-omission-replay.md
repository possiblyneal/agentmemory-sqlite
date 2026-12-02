# Startup Insight omission on the full archived development cohort

The paired replay compared the session-start Injection built from fork main
`c1baac08` with a treatment that omits selected Insights after charging
their budget. The treatment preserves the other selected blocks and
leaves the vacated space unused. This is the standalone experiment for
[#612](https://github.com/possiblyneal/agentmemory-sqlite/issues/612).

## Frozen inputs

Both `eval:arm` runs restored the same 40 development checkpoints.
The archive recorded 55 successful Summary calls, zero failed Summary
calls and 13 failed Compression calls out of 12,983. The replay froze
the daemon clock at the archive's recorded completion time, used the
2,000-token startup budget, and used BM25 with embeddings disabled.
Each arm exercised the ordinary session-start endpoint with its own
build. Neither arm had a failed startup probe.

The reconstructed decision key used the repository's extraction and
labelling rubrics over the compatible frozen transcripts. Source
decisions came from typed Operator inputs or question answers in earlier,
same-project Sessions contained in the checkpoint. The 119 labelled
prompts in the full cohort produced 826 decision-prompt items from 384
extracted decisions. All 826 items were reachable in the archived stores.
The holdout stayed sealed.

## Results

The treatment changed 17 of 40 startup Injections. Text fell from
165,685 to 131,837 characters.

The local `general-eval-b` judge saw each decision and complete startup
Injection separately with the arm label omitted. It used temperature 0,
seed 42, and thinking disabled. The 318 reused verdicts matched the
decision text and complete Injection at the byte level. The new calls
filled the same exact-verdict cache for both arms. The arm wrapper
rescored the frozen checkpoints with that cache, and `eval:compare`
paired the resulting decisions by Session, turn and decision ID.

| Unit | Both delivered | Control only | Treatment only | Neither |
| --- | ---: | ---: | ---: | ---: |
| Decision-prompt items | 51 | 0 | 0 | 775 |
| Distinct decision-start pairs | 24 | 0 | 0 | 419 |

There were 628 exact verdicts, including 310 new local judgments.
Treatment saved 33,848 characters (20.4%) and had zero net item loss.
Of the 306 items at starts with different text, four were delivered
by both arms and 302 by neither. In all 17 changed Injections, deleting
the selected Insights block reproduced the treatment text exactly.

Both builds passed `npm run eval:gate`. The coding-life fixture
selected no Insights and had the same 0.813 startup Recall in each arm.
The paired historical replay measures the treatment on starts where
Insights were selected.

## Verdict

Keep the experimental result. The ticket required a net loss of at
most two items and a passing coding-life gate. Both criteria passed on
the archived development cohort. Each arm delivered 51 of the 826
items, and a decision can count at several prompts in the same
Session. The result describes this cohort's startup decision delivery
under the measured omission.

## Reproduce

Create control and treatment refs from the shared startup replay
runner. At the treatment ref, keep the existing `mem::context` budget
accounting and omit the selected Insights block and its references
from the emitted context. Apply the omission at the session-start
endpoint. In a scratch archive, keep the manifests, SQLite files,
transcripts, decision key, and exact judgment cache together.

Run each ref with `npm run eval:arm -- --ref <ref> --label <arm>
--archive <checkpoint-dir> --startup-only --cached-decisions
--key <absolute-shared-key> --projects=<archive-projects>`. Supply the
same replay split and frozen corpus to both arms, with an absolute
`--root` for an archive outside the default transcript root. Use
separate instances for concurrent probes.
Use `npm run eval:compare -- <control> <treatment>` for the pairing
and `npm run eval:gate` on each build. The startup capture mode can
render the texts before the judge cache is ready. The verdict cache
sits at `<shared-key>.verdicts.ndjson`.

The [earlier pilot](2026-12-02-recall-follow-through.md#scoring-omission-of-startup-insights-612)
covered the changed starts with a smaller key.
