# 2026-11-30 — corrections as pinned rules (#600, H06)

**Commit:** `74605ddd` (the `summarizeOutcome` fix) plus this PR's runner changes
**Bench:** replay over the Operator's own transcripts, dev split only, with a frozen correction key
**N:** 32 replayed Sessions (53 selected, 32 checkpoints); 26 paired reachable key items, of 66 key items
**K:** an Injection is scored whole
**Hardware:** Linux 6.12, 12 cores, Node v22.23.4
**Embeddings:** the daemon's default
**LLM:** the shell's OpenAI-compatible endpoint, model `general`, reasoning effort `none` (summaries, key extraction, judge)

## Headline

Inconclusive; nothing ships and the holdout stays sealed. Promoting every detected Operator correction to a `type: "rule"` Memory delivered 10 of 26 reachable items by either surface against 8 for the control (both 7, control only 1, treatment only 3; exact McNemar p = 0.625). Delivered by the item's turn, the arms tie at 10 of 26 (both 9, control only 1, treatment only 1). The decision rule also requires no rise in unsupported rules, and it fails: 23 of the 35 distinct pinned rules match no correction in the key, and the control pins none.

## Paired result (dev, control = `--rules-arm none`, treatment = `--rules-arm corrections`)

| Metric | Control | Treatment |
|---|---|---|
| Items delivered by either surface | 8 | 10 |
| Items delivered by turn | 10 | 10 |
| `decisionRecall.sessionStart.hit` | 8 | 8 |
| `decisionRecall.promptSubmit.hit` | 0 | 2 |
| `decisionRecall.promptSubmitByTurn.hit` | 2 | 4 |
| `rightMoment.injection.hit` | 2 of 9 | 4 of 9 |
| `rightContent.injectedItems` | 194 | 282 |
| `rightContent.injectionChars` | 193,810 | 202,366 |
| `rightContent.usedShare` | 0.0567 | 0.0532 |
| `rightScope.leaks` | 0 | 0 |
| `failedProbes` | 0 | 0 |

## Rule audit (treatment)

| Measure | Value |
|---|---|
| Rules detected by `isCorrection` over typed turns | 35 |
| Detected rules the key supports | 12 |
| Key corrections / of which detected | 93 / 12 |
| Active Operator-weeks | 8 |
| Detected rules per Operator-week | 4.38 |
| Distinct pinned rules / unsupported | 35 / 23 |
| Pinned instances / unsupported | 99 / 73 |
| Pinned instances later superseded (stale) | 0 |
| Largest share of the session-start budget taken by the Rules block | 0.218 |

## Methodology

- **Correction key** (`npm run eval:correction-key`): the decision-key extractor run over typed turns only, with the Agent's preceding reply as context, then a pairwise LLM check for a later same-project correction that supersedes an earlier one. 93 corrections, 49 prompts that repeat one, 66 items, 3 superseded pairs. The key is private under `tmp/eval-corrections/`.
- **Arms**: one save pass (cumulative checkpoints, `--llm-summary`) shared by both arms; each arm then probes from the same checkpoints. The treatment writes, before each Session, a `remember` call with `type: "rule"` for every `isCorrection` typed turn from earlier Sessions of the same project (`--rules-arm corrections`).
- **Save pass**: the first runs hit `session_not_found` on a leading Stop and broker timeouts; the pass was redone from Session 34 after the `summarizeOutcome` fix. Final: `failedSummarizeCalls` 0 and every `[n/53]` line `failed=0`.
- **Tolerances**: no numeric tolerances were fixed before the dev run. The only pre-set criterion was the issue's: more recurring corrections pre-empted by an injected rule, with no rise in unsupported or stale rules. That is the basis for the verdict, and the verdict was not tuned after the numbers.
- **Holdout**: not opened; `eval/holdout-ledger.ndjson` is untouched.

## Reproduce

```sh
git checkout <this PR's head>
npm ci && npm run build
npm run eval:correction-key -- --projects=<dir>,... --root <frozen copy> --cap 12 --min-turns 2
npm run eval:replay -- --projects=<dir>,... --root <frozen copy> --cap 12 --min-turns 2 --max-prompts 40 --llm-summary --decision-key --key tmp/eval-corrections/correction-key.json --save-checkpoints --split dev --instance 600 --out tmp/eval-corrections/save-dev
for arm in none corrections; do npm run eval:replay -- <same flags> --from-checkpoints tmp/eval-corrections/save-dev/checkpoints --rules-arm $arm --out tmp/eval-corrections/probe-dev-$arm; done
npm run eval:compare -- tmp/eval-corrections/probe-dev-none tmp/eval-corrections/probe-dev-corrections
npx tsx eval/runner/correction-report.ts --projects=<dir>,... --root <frozen copy> --cap 12 --min-turns 2 --key tmp/eval-corrections/correction-key.json --treatment tmp/eval-corrections/probe-dev-corrections   # rule audit
```

## Notes

- n = 26 paired items cannot separate a 2-item gain from noise; the by-turn tie says the extra either-surface deliveries land at other turns.
- The `isCorrection` regex pins many turns that are not durable rules (23 of 35 unsupported by the key); the key is strict (LLM-extracted, 12 of 93 corrections matched by detection), so unsupported means "not in the key", not "wrong".
- Only 3 superseded pairs exist, so the stale-rule clause (0 stale instances) is weakly tested.
- Injected chars rose 4.4% (193,810 to 202,366) and injected items 45% (194 to 282), with `usedShare` flat.
