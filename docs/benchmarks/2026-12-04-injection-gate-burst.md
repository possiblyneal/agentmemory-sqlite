# 2026-12-04 — Injection Gate under a Session burst

**Commit:** `5bd3c7e4` (main) plus the `Injection Gate call` log line in `src/functions/prompt-rerank.ts`, which `7b598bf9` commits; both arms ran the same build, and the line only logs, so `5bd3c7e4` should reproduce the bench (no diff of the bench-time tree was saved, so that it held nothing else is unverified)
**Bench:** `npm run eval:burst` (`eval/runner/burst.ts`): virtual Sessions opening within 2 s over a restarted daemon, hook-shaped traffic, calls abandoned at the hooks' 2,500 ms deadline (`INJECT_TIMEOUT_MS`)
**N:** 8 and 32 Sessions per run, 5 runs per arm; 20,000 seeded Observations (12 Sessions of one project, this repository's own text)
**K:** none (latency only)
**Hardware:** Linux 6.12.116, 12 cores, Node 22.23.4, BM25 only (`embeddings: "none"`), no LLM; shared with other agents, so the load average before each run is listed
**Arms:** `gate off` (`AGENTMEMORY_PROMPT_RERANK_URL` unset, so `eval/runner/sandbox.ts` forces `AGENTMEMORY_PROMPT_RERANK=off`) and `gate on` (the URL set to the production default, `http://ai.lan:9202/v1/rerank`, 1,000 ms cap)

## Headline

At 32 Sessions opening together, the Injection Gate on leaves a median 9 of 32 first prompt-submit Injections in time (7 to 11 over five runs); with it off, all 32 were in time in every run. At 8 Sessions every first prompt was in time with the gate on or off, but the gate raised the median first-prompt p50 from 130 ms to 611 ms. Session-start Injections (not gated) were in time in every run of every arm, and `/livez` max stayed at or under 1,276 ms, so the loss is queueing behind a slow stage, not a stalled event loop.

This is a measurement of where the time goes in a synthetic burst, not a change to ship. Nothing here tests a lever.

## Per run

"In time" counts calls answered within 2,500 ms; a call still pending then reads as 2,500 ms, so a p50 or p95 of 2,500 means at least half or 5 percent were late. Later p95 is the p95 of the Sessions' later prompts (every 8th tool call).

| Arm | Sessions | Run | Load before | First in time | First p50 (ms) | First p95 (ms) | Session-start in time | Later p95 (ms) | `/livez` max (ms) |
|---|---|---|---|---|---|---|---|---|---|
| gate off | 8 | 1 | 2.4 | 8 / 8 | 130 | 283 | 8 / 8 | 178 | 214 |
| gate off | 8 | 2 | 2.5 | 8 / 8 | 147 | 195 | 8 / 8 | 170 | 235 |
| gate off | 8 | 3 | 1.9 | 8 / 8 | 133 | 243 | 8 / 8 | 169 | 168 |
| gate off | 8 | 4 | 2.8 | 8 / 8 | 127 | 254 | 8 / 8 | 145 | 203 |
| gate off | 8 | 5 | 2.6 | 8 / 8 | 112 | 234 | 8 / 8 | 194 | 178 |
| gate on | 8 | 1 | 2 | 8 / 8 | 512 | 749 | 8 / 8 | 499 | 198 |
| gate on | 8 | 2 | 1.9 | 8 / 8 | 912 | 1803 | 8 / 8 | 383 | 280 |
| gate on | 8 | 3 | 2.2 | 8 / 8 | 611 | 1041 | 8 / 8 | 837 | 165 |
| gate on | 8 | 4 | 2 | 8 / 8 | 1204 | 1805 | 8 / 8 | 1136 | 215 |
| gate on | 8 | 5 | 2.5 | 8 / 8 | 550 | 714 | 8 / 8 | 475 | 182 |
| gate off | 32 | 1 | 1.3 | 32 / 32 | 930 | 1457 | 32 / 32 | 273 | 226 |
| gate off | 32 | 2 | 2.9 | 32 / 32 | 811 | 1398 | 32 / 32 | 275 | 777 |
| gate off | 32 | 3 | 2.7 | 32 / 32 | 709 | 1101 | 32 / 32 | 780 | 854 |
| gate off | 32 | 4 | 2.6 | 32 / 32 | 541 | 1224 | 32 / 32 | 461 | 324 |
| gate off | 32 | 5 | 2.5 | 32 / 32 | 966 | 1737 | 32 / 32 | 435 | 495 |
| gate on | 32 | 1 | 1.3 | 10 / 32 | 2500 | 2501 | 32 / 32 | 2501 | 225 |
| gate on | 32 | 2 | 2 | 9 / 32 | 2500 | 2501 | 32 / 32 | 2501 | 373 |
| gate on | 32 | 3 | 2.7 | 7 / 32 | 2500 | 2501 | 32 / 32 | 2501 | 546 |
| gate on | 32 | 4 | 1.7 | 8 / 32 | 2500 | 2501 | 32 / 32 | 2501 | 1276 |
| gate on | 32 | 5 | 2.5 | 11 / 32 | 2500 | 2501 | 32 / 32 | 2501 | 269 |

| Arm | Sessions | First in time, median (runs) | First p50 median (ms) | Later p95 median (ms) | `/livez` max median (ms) |
|---|---|---|---|---|---|
| gate off | 8 | 8 / 8 (all 5) | 130 | 170 | 203 |
| gate on | 8 | 8 / 8 (all 5) | 611 | 499 | 198 |
| gate off | 32 | 32 / 32 (all 5) | 811 | 435 | 495 |
| gate on | 32 | 9 / 32 (10, 9, 7, 8, 11) | 2,500 | 2,501 | 373 |

## Isolated reranker timing, same day

Measured directly on `ai.lan:9202` with a 10-document body (about 350 characters each) and the production query shape, outside this bench:

| Probe | Result |
|---|---|
| 10 sequential calls | 0.11 to 0.36 s (median about 0.25 s) |
| 5 concurrent calls | 0.27, 0.46, 0.72, 0.90, 1.14 s |

The concurrent calls finish one after another, so the reranker serves them one at a time. The fifth call passes the gate's 1,000 ms cap, where `relevantOrder` fails open to BM25 and starts its 60 s cooldown (`RERANK_COOLDOWN_MS`). Against the live daemon (pid 2020, restarted 12:12 EST), 12 sequential `prompt-context` requests took 0.20 to 0.78 s (median about 0.44 s) and the reranker is roughly half of that. That attribution is by subtraction of medians from two separate probes, not from an on/off run on the live store.

## Method

- Driver and workload as in [2026-11-13-session-burst.md](./2026-11-13-session-burst.md), with the deadline at 2,500 ms (#397, #432) and `--max-load` at its default of 3.
- Runs alternated by arm: for each run number `n` from 1 to 5, `off` then `on` at 8 Sessions, then `off` then `on` at 32 (`tmp/ab-burst.sh`), so host load drift falls on both arms.
- Same seeds per run number across arms (`prng(1000 + run)`).
- Port block `--instance 47`, per-run HOME and store under `tmp/eval-sandbox/`.

## Limits

- **Gate engagement is inferred, not read.** The run files carry no gate call or fallback counts, and the sandbox daemon's log was not kept. The `gate on` arm's latency jump and its identical setup to `gate off` apart from the URL are the evidence the gate ran. The `Injection Gate call` log line added with this scorecard would record it next time. `eval/README.md` (Query arms) reads `injectionGate` (`{calls, fallbacks}`) from the sandbox's `/diagnostics`; the burst runner does not, so a later run should record it.
- **Whether the gate fell back or timed out in the `on` arm is unknown.** A 1,000 ms cap with a 60 s cooldown could have made later calls skip it. The p50 of 2,500 ms at 32 Sessions says most first prompts were late whichever path they took.
- **32 Sessions in 2 s is harsher than the live traffic.** The live misses came with a handful of Sessions. This bench shows no loss at 8 Sessions, and the 3 to 5 Session range was not measured.
- **The reranker is shared.** Other traffic on `ai.lan:9202` during the runs was not checked.
- **Synthetic text.** The seed is this repository's source, which has more near-twin overlap than real Observations.
- **Live-daemon fault is not reproduced.** The 3 Missed Injections that prompted this run came from a daemon that restarted afterward; their daemon's gate timings do not exist.

## Reproduce

```sh
git checkout 5bd3c7e4
npm ci && npm run build
npm run eval:burst -- --runs 0 --label seed
for n in 1 2 3 4 5; do
  for S in 8 32; do
    env -u AGENTMEMORY_PROMPT_RERANK_URL npm run eval:burst -- --label off-s$S --sessions $S --runs $n
    AGENTMEMORY_PROMPT_RERANK_URL=http://ai.lan:9202/v1/rerank npm run eval:burst -- --label on-s$S --sessions $S --runs $n
  done
done
```

`eval:burst` skips a run whose `run-<n>.json` already exists (`eval/runner/burst.ts:175`), so each pass of the loop adds run `n` only. The reranker timings under Isolated reranker timing were one-off probes against `http://ai.lan:9202/v1/rerank` and the live daemon, taken by hand and not reproducible from this block. Results land in `tmp/eval-burst/<label>/run-<n>.json`; `--cli` is not used, so both arms run the current `dist/`.
