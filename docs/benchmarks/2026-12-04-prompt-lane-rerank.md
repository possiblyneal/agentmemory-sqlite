# 2026-12-04 — Releasing the prompt-context lane during the rerank (#643)

**Verdict:** rejected. At 32 Sessions the candidate's median first Injections in time were 5 of 32, against 6 of 32 for `main`; the keep rule needed the gate-off count of 32.
**Candidate:** `api::prompt-context` ran `mem::prompt-context`'s search and rendering in two `ShedQueue` turns and awaited `gateByRelevance` between them, so reranks overlap (`src/functions/prompt-context.ts`, `src/triggers/api.ts`, `test/prompt-rerank-gate.test.ts`; 155 insertions, 74 deletions). Typecheck and the 31 tests of `test/prompt-rerank-gate.test.ts` passed; the diff is not committed (posted as a comment on #643, which holds the lane build's source).
**Base:** `0adc1156` (main). Both arms are built copies run with `--cli` (`tmp/burst-builds/main`, `tmp/burst-builds/lane`).
**Bench:** `npm run eval:burst`, same setup as [the gate-off baseline](./2026-12-04-injection-gate-burst.md): 20,000 seeded Observations, calls abandoned at 2,500 ms, BM25 only, gate on (`AGENTMEMORY_PROMPT_RERANK_URL=http://ai.lan:9202/v1/rerank`, 1,000 ms cap), 8 and 32 Sessions, 5 runs per arm, `--max-load 8`. The runner proceeds after its wait limit, so lane-32 run 4 ran at load 10.3, above that ceiling (its `/livez` max was 3,476 ms).
**Host load:** 4.4 to 10.3 before a run (the baseline scorecard ran at 1.3 to 2.9), so these numbers are not comparable with that scorecard's; only the two arms here are compared, and they ran interleaved.

## Per run

| Arm | Sessions | Run | Load before | First in time | First p50 (ms) | Session-start in time | Later p95 (ms) | `/livez` max (ms) |
|---|---|---|---|---|---|---|---|---|
| main | 8 | 1 | 6.9 | 7 / 8 | 1561 | 8 / 8 | 798 | 517 |
| lane | 8 | 1 | 7.9 | 8 / 8 | 565 | 8 / 8 | 555 | 197 |
| main | 8 | 2 | 6.2 | 7 / 8 | 1150 | 8 / 8 | 589 | 549 |
| lane | 8 | 2 | 7.0 | 8 / 8 | 582 | 8 / 8 | 590 | 560 |
| main | 8 | 3 | 5.5 | 8 / 8 | 697 | 8 / 8 | 933 | 389 |
| lane | 8 | 3 | 6.9 | 8 / 8 | 631 | 8 / 8 | 944 | 530 |
| main | 8 | 4 | 7.7 | 8 / 8 | 1535 | 8 / 8 | 1054 | 260 |
| lane | 8 | 4 | 7.9 | 8 / 8 | 865 | 8 / 8 | 535 | 212 |
| main | 8 | 5 | 7.7 | 8 / 8 | 1572 | 8 / 8 | 855 | 196 |
| lane | 8 | 5 | 5.3 | 8 / 8 | 809 | 8 / 8 | 819 | 1323 |
| main | 32 | 1 | 7.5 | 6 / 32 | 2500 | 32 / 32 | 2503 | 965 |
| lane | 32 | 1 | 7.3 | 9 / 32 | 2500 | 32 / 32 | 582 | 267 |
| main | 32 | 2 | 6.8 | 6 / 32 | 2500 | 32 / 32 | 2501 | 992 |
| lane | 32 | 2 | 7.0 | 9 / 32 | 2500 | 32 / 32 | 498 | 806 |
| main | 32 | 3 | 5.5 | 5 / 32 | 2500 | 32 / 32 | 2501 | 239 |
| lane | 32 | 3 | 4.4 | 0 / 32 | 2501 | 31 / 32 | 2500 | 1463 |
| main | 32 | 4 | 7.8 | 5 / 32 | 2501 | 32 / 32 | 2501 | 1825 |
| lane | 32 | 4 | 10.3 | 5 / 32 | 2500 | 32 / 32 | 397 | 3476 |
| main | 32 | 5 | 7.2 | 6 / 32 | 2500 | 32 / 32 | 2501 | 879 |
| lane | 32 | 5 | 5.5 | 2 / 32 | 2500 | 32 / 32 | 640 | 974 |

| Arm | Sessions | First in time, median (runs) | First p50 median (ms) | Later p95 median (ms) |
|---|---|---|---|---|
| main | 8 | 8 / 8 (7, 7, 8, 8, 8) | 1535 | 855 |
| lane | 8 | 8 / 8 (all 5) | 631 | 590 |
| main | 32 | 6 / 32 (6, 6, 5, 5, 6) | 2500 | 2501 |
| lane | 32 | 5 / 32 (9, 9, 0, 5, 2) | 2500 | 582 |

## Reading

- At 8 Sessions the lane change lowered the median first-prompt p50 from 1,535 to 631 ms and put every first Injection in time in all 5 runs (main missed one in 2 of 5).
- At 32 Sessions the first Injections in time did not improve: median 5 against 6, and the lane arm's runs spread from 0 to 9. Its later-prompt p95 fell (median 582 against 2,501 ms, but 2,500 in run 3), which the keep rule's second clause asked for, yet the first clause fails.
- Why the first Injections still miss was not measured in these runs. The baseline scorecard's one-off probe found the reranker answers 5 concurrent calls one after another (0.27 to 1.14 s), so overlapping the calls would move the wait from the lane to the reranker rather than remove it; this run did not read gate fallbacks or the cooldown, so that is a hypothesis.
- Run 3 of the lane arm (0 of 32 in time, 31 of 32 session-starts) had the lowest load before the run of the lane's 32-Session runs (4.4); load during the run was not recorded, and its `/livez` max was 1,463 ms.

## Reproduce

```
npm run build && cp -r dist tmp/burst-builds/<arm>      # main at 0adc1156; lane = main plus the candidate diff
AGENTMEMORY_PROMPT_RERANK_URL=http://ai.lan:9202/v1/rerank npm run eval:burst -- --label <arm>-<n> --cli tmp/burst-builds/<arm>/cli.mjs --sessions <n> --runs <r> --max-load 8 --instance 595
```
