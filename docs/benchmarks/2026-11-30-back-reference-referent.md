# 2026-11-30 — back-reference prompts and the referent Summary (#602, H08)

**Commit:** `ba53b0dc` (baseline revision; no production code changed)
**Bench:** `eval:replay` dev split over the Operator's own transcripts, no LLM (private; only aggregates here)
**N:** 5 dev back-reference turns (all the first typed turn of their Session)
**K:** an Injection is scored whole (session-start plus that turn's prompt-context)
**Hardware:** Linux 6.12, shared host at load average 40 to 50, node from `npm ci`
**Embeddings:** on-device (replay default)
**LLM:** none. The shell had no `OPENAI_*`, so no Session has a Summary; the treatment's Summary content is not measured.

## Headline

Control already delivered an Observation from the referent Session on 5 of 5 dev back-reference turns, so the premise ("keyword search does not find the referent") did not hold on this cohort. Resolving the referent by recency picks the right Session on 1 of 5 turns, and that one was already delivered. Paired counts below.

| Pairing (dev, n = 5) | Count |
|---|---|
| Referent delivered by control and by treatment | 5 |
| Treatment only (B-only) | 0 |
| Control only (A-only) | 0 |
| Neither | 0 |
| Recency resolves the referent | 1 of 5 |

Pre-registered rule (fixed before any probe was read, `tmp/602/prereg.md`): kept only with B-only >= 6 and A-only = 0 (exact McNemar p < 0.05). With 5 reachable items p < 0.05 cannot be reached, and B-only is 0. Verdict: rejected on the dev cohort (also underpowered, see Notes). Holdout was not scored.

## Cohort

- Candidates: 8 cue regexes over every typed turn of every non-`-cache` project directory under `~/.claude/projects` at 2026-11-30: 4,197 typed turns in 539 Sessions with at least 2 turns, 23 matches.
- Read by hand: 13 were not back-references (4 were "Continue work from the prior Orca session using the context below" prompts that embed the referent, others used "last" in another sense). 10 were back-references to a prior event; 5 of them fall in the dev split and are the 5 approvals-review turns below, the other 5 are in the holdout split and were not scored.
- Dev referents, labelled by hand from the Sessions' first turns: each turn asks to re-run the earlier tool-approvals review; referent is the previous Session that did that review (chain 27b542c2, d129a3e7, 6e2e6114, 5df20cf5, 14dadb03).

## Per turn (control, dev)

| Turn's Session | Referent | Most recent prior Session in project | Back distance of referent | Control delivered referent | Observations from referent / all Observations injected |
|---|---|---|---|---|---|
| d129a3e7 | 27b542c2 | 27b542c2 | 1 | yes | 8 / 8 |
| 130db91a | d129a3e7 | 4dd57562 | 7 | yes | 2 / 13 |
| 5df20cf5 | 6e2e6114 | fb805179 | 18 | yes | 1 / 13 |
| 14dadb03 | 5df20cf5 | 6980e781 | 11 | yes | 1 / 13 |
| 12051e61 | 14dadb03 | 1c5a563e | 19 | yes | 1 / 13 |

Delivery was read from the Injection's Observation ids mapped to their Session in the restored checkpoint store. The referent's Observations were present but sat among Observations from unrelated recent Sessions (5 of 13 from the most recent prior Session on 3 turns), so recency would add noise there.

## Methodology

- Frozen corpus `tmp/602/corpus` (top-level transcripts only), 3 projects (devex, football-pro and their worktrees; 135 directories), 169 Sessions, `--cap 1000 --min-turns 2`, `--instance 602`, default split `dev` (102 scored Sessions).
- Control is the replay's prompt-context and session-start probes against a store holding only earlier Sessions.
- Treatment is simulated offline, not shipped: control plus the Summary of the most recent prior Session of the project. A turn counts as delivered if control delivered or the referent is that Session.

## Reproduce

```sh
git checkout ba53b0dc && npm ci && npm run build
npm run eval:replay -- --projects=<devex and football-pro dirs> --root <frozen corpus> --cap 1000 --min-turns 2 --instance 602 --save-checkpoints --out tmp/602/out/ckpt
npm run eval:replay -- <same flags> --from-checkpoints tmp/602/out/ckpt/checkpoints --out tmp/602/out/probe
```

## Notes

- Back-reference turns are rare: 10 plausible of 4,197 typed turns (0.24%), and 5 usable on dev, all one repeated task. A sound paired test needs at least 6 reachable items.
- Unmeasured: a real Summary's content (needs `--llm-summary` and the broker, absent here), Missed and Empty Injections under the treatment (a prompt-submit addition adds latency, not measured), and the 5 holdout turns.
- Referents of the 5 non-dev turns were mostly unresolved by hand (unverified).
