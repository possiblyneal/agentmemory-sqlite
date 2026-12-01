# 2026-11-30 — Exact-decision Summary control (#596)

**Commit:** `2b6ba571` (eval-side runner only, no production change)
**Bench:** `eval:replay --from-checkpoints --decision-key --attribute` on the first 5 dev Sessions (checkpoints 000 to 004 of an 18-Session save pass), `--max-prompts 3`
**N:** 458 paired reachable decision items, 0 unreachable, 5 probed Sessions
**Hardware:** local, Node v22.23.4, 12 cores
**LLM:** Summaries and the decision judge through the shared broker profile `general-eval-b` (`SUMMARIZE_CHUNK_CONCURRENCY=1`); the same verdict cache served all three arms
**Arms:** `base` (the save pass as saved), `front` and `append` (copies of its checkpoints, changed only as below)

## Headline

Finding, not a lever. Putting the verified decision into its Session's Summary raises decisions delivered by either surface from 82 to 166 of 458 (17.9% to 36.2%) when it leads the Summary (`front`), and from 82 to 112 (24.5%) when it is appended after the Summary's own decisions (`append`). So 64% of key decisions are still undelivered even with the exact decision in the Summary's first slot: Summary content is not the only limit, and a fix that only improves what Summaries contain has a ceiling near 36% on this cohort.

## Paired results

`eval:compare tmp/out/base tmp/out/<arm>`, same-turn delivery by either surface, 458 paired items:

| Arm | Delivered | both | base-only | arm-only | neither | exact McNemar p |
|---|---|---|---|---|---|---|
| base | 82 | | | | | |
| front | 166 | 20 | 62 | 146 | 230 | 5.42e-9 |
| append | 112 | 82 | 0 | 30 | 346 | 1.86e-9 |

| Arm | Session start hit | Prompt submit hit | Prompt submit by turn | Either |
|---|---|---|---|---|
| base | 76 | 6 | 15 | 82 |
| front | 156 | 10 | 24 | 166 |
| append | 106 | 6 | 15 | 112 |

## Where the misses were (labels from `--attribute`)

Counts are items; each arm is relabelled by its own probe, so a row's `n` moves between arms.

| Label | base n / delivered | front n / delivered | append n / delivered |
|---|---|---|---|
| no-summary (eligibility) | 0 / 0 | 0 / 0 | 0 / 0 |
| not-in-summary (eligibility) | 242 / 9 | 9 / 1 | 0 / 0 |
| beyond-render-cap (rendering) | 98 / 0 | 198 / 0 | 310 / 9 |
| in-render-cap (ranking or judging) | 118 / 73 | 251 / 165 | 148 / 103 |

- **Eligibility** is the largest base failure: 242 of 458 items (53%) were not in the Summary at all, and 9 of those were delivered anyway.
- **Rendering** is next: 98 base items were in the Summary past the first 10 decisions (`MAX_DECISIONS`), none delivered. `append` moves 212 more items there (310 in all) and delivers 9; `front` pushes decisions out the other way, which is the source of its 62 base-only items (the mechanism is inferred from the label shift, not traced per item).
- **Ranking** is what remains with the exact decision first: of 251 in-cap items under `front`, 86 (34%) were still undelivered.

## Methodology

- **Control** (`eval/runner/exact-decision-control.ts`): for each baseline decision outcome labelled `not-in-summary` or `beyond-render-cap`, the key decision is written into its origin Session's Summary row (`mem:summaries`, `keyDecisions`) in a copy of the checkpoint, only when the source operator-input snippet (first 60 normalized chars) appears in that Session's stored Observations, so the decision was in pre-turn Summary input. 448 of 458 labelled items verified; the 10 unverified (all `beyond-render-cap`) were left alone. 330 verified missing items map to 60 decision writes across checkpoints (38 distinct decisions, 6,172 chars). Ranking code, render budget and deadline are unchanged; only the Summary row differs.
- **Tolerances, fixed before the probes:** the headline is the paired same-turn count and exact McNemar p from `eval:compare`; no holdout look was taken, so none is claimed.
- **Cost:** `injectionChars` over the 10 injected items, base 20,752, front 20,164, append 21,065; stored bytes 8,142,848 base, 8,151,040 front.

## Limits

- Only Sessions 1 to 5 of 18 were probed and only 3 prompts each; Sessions 6 to 18 were not run. The full-cohort save pass was estimated at about 10 hours on the shared broker and was stopped after the fifth checkpoint. A hand-written `run.json` (`failedSummarizeCalls` 0, true per the save log for Sessions 1 to 4) satisfies `eval:compare`.
- The 458 items are clustered in 5 Sessions and 60 writes, so McNemar's independence assumption is optimistic; read the p values as direction, not precision.
- `front` is an upper bound, not a design; `append` is closer to what a Summary fix could deliver.
- `typical` has 0 Sessions in this cohort, so the pooled-versus-typical rule cannot be applied.

## Reproduce

```sh
git checkout 2b6ba571
npm ci && npm run build
npm run eval:decision-key -- --projects=<dir>,...
npm run eval:replay -- --projects=<dir>,... --cap 40 --min-turns 2 --save-checkpoints <dir>   # stop after checkpoint 004
npm run eval:replay -- --projects=<dir>,... --cap 40 --min-turns 2 --max-prompts 3 --from-checkpoints <dir> --decision-key --attribute --out tmp/out/base
npx tsx eval/runner/exact-decision-control.ts --from <dir> --baseline tmp/out/base/scores.ndjson --out tmp/ctl-front --mode front --projects=<dir>,... --root <root>
# same with --mode append, then probe each with the baseline's flags
npm run eval:compare -- tmp/out/base tmp/out/front
npm run eval:compare -- tmp/out/base tmp/out/append
```
