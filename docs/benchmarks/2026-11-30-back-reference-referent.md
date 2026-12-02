# 2026-11-30 — back-reference prompts and the referent Summary (#602, H08)

**Commit:** `ba53b0dc` (baseline revision; no production code changed)
**Bench:** `eval:replay` dev split over the Operator's own transcripts, no LLM (private; only aggregates here)
**N:** 5 dev back-reference turns (all the first typed turn of their Session)
**K:** an Injection is scored whole (session-start plus that turn's prompt-context)
**Hardware:** Linux 6.12, shared host at load average 40 to 50, node from `npm ci`
**Embeddings:** on-device (replay default)
**LLM:** none. The shell had no `OPENAI_*`, so no Session has a Summary; the treatment's Summary content is not measured.

## Headline

The Summary experiment is **inconclusive**. Control Injections included an Observation from the referent Session on all 5 dev turns. Recency selected the right Session on 1 of 5 turns, which the control already reached. All 5 turns came from the same repeated task.

| Simulated Session reachability (dev, n = 5) | Count |
|---|---|
| Referent reached by control and by the control-plus-recency simulation | 5 |
| Treatment only (B-only) | 0 |
| Control only (A-only) | 0 |
| Neither | 0 |
| Recency resolves the referent | 1 of 5 |

The decision rule fixed before the probe (`tmp/602/prereg.md`) required B-only >= 6 and A-only = 0 (exact McNemar p < 0.05). Five turns cannot meet that threshold. Summary content and Missed and Empty Injections were unmeasured. Holdout was not scored.

## Cohort

- Candidates: 8 cue regexes over every typed turn of every non-`-cache` project directory under `~/.claude/projects` at 2026-11-30: 4,197 typed turns in 539 Sessions with at least 2 turns, 23 matches.
- Manual review retained 10 back-references to a prior event. Five fell in dev and five in the unscored holdout. The dev turns all repeated the same review task. Each referent was the previous Session that performed that task.

## Methodology

- Frozen corpus `tmp/602/corpus` (top-level transcripts only), 3 projects across 135 directories, 169 Sessions, `--cap 1000 --min-turns 2`, `--instance 602`, default split `dev` (102 scored Sessions).
- Control is the replay's prompt-context and session-start probes against a store holding only earlier Sessions.
- Map each injected Observation ID to its Session in the restored checkpoint. The offline recency simulation counts a turn as reached if the control included a referent Observation or the most recent prior Session in the project was the referent. The replay produced no Summaries.

## Reproduce

```sh
git checkout ba53b0dc && npm ci && npm run build
npm run eval:replay -- --projects=<recorded project dirs> --root <frozen corpus> --cap 1000 --min-turns 2 --instance 602 --save-checkpoints --out tmp/602/out/ckpt
npm run eval:replay -- <same flags> --from-checkpoints tmp/602/out/ckpt/checkpoints --out tmp/602/out/probe
```

## Notes

- Retry when the dev corpus has at least 6 reachable back-reference turns with distinct referents and a run with `--llm-summary` shows control missing the referent Summary. Run the treatment and count timely Summary delivery, Missed Injections and Empty Injections.
- Unmeasured: a real Summary's content (needs `--llm-summary` and the broker, absent here), Missed and Empty Injections under the treatment (a prompt-submit addition adds latency, not measured), and the 5 holdout turns.
- Referents of the 5 non-dev turns were mostly unresolved by hand (unverified).
