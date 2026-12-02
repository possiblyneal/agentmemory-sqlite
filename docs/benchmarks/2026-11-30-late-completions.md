# Late daemon completions against hook deliveries (#595)

Daemon-side Injection Records are written when the daemon finishes, so a prompt-submit response that arrives after the hook gave up at `INJECT_TIMEOUT_MS` (2,500 ms) is still counted and recorded as an Injection. Aggregates only; raw runs and the store copy stay under `tmp/`. Production timeouts and code are unchanged.

## Method

**Synthetic, paired by request.** `npm run eval:late-completions` (`eval/runner/late-completions.ts`) runs the `eval:burst` workload (20,000-Observation seed, instance 595) with hook-style calls at the 2,500 ms deadline. Each call gets an opaque request id kept on the client (the daemon never sees it: a hook has one call per Session in flight, so Session + send time pins the daemon's Record). After the run, plus 15 s for the daemon to finish abandoned work, the Records are read back per Session (`GET /agentmemory/injections`) and paired to calls (`eval/runner/late-completions-core.ts`, `pairCalls`). A call is `delivered` (answered in time), `late` (hook abandoned it, daemon recorded it) or `unrecorded` (hook abandoned it, no Record: a shed 503 or a failed run). Records here are all non-empty, so useful equals late-useful. Idle is 2 Sessions prompting every 2nd step for 90 s; burst is 32 and 64 Sessions at the `eval:burst` defaults.

**Live, read-only.** `npm run eval:late-completions-live` over a `VACUUM INTO` copy of the live store (`tmp/595/live-copy.sqlite`, 2026-11-23 to 2026-11-30) and `~/.agentmemory/missed-injections.jsonl`: each prompt-submit timeout row is matched to the earliest unclaimed prompt-submit Record written within a window after it, against 10 shifted controls (+-1, 2, 3, 5, 7 min). Delivery-delay sweep with the text fixed: for the 509 injected evidence items the Session later touched, the share whose first use came within the delay of the Injection, so late text would arrive after the Agent acted without it.

## Results: synthetic, prompt-submit only

Host load average before each run was 22.6 to 40.2 (shared host, other agents running), so "idle" is not an idle host.

| Scenario | Runs | Calls | Delivered | Late (daemon-recorded) | Unrecorded | Late share of daemon-recorded |
|---|---|---|---|---|---|---|
| idle, 2 Sessions | 3 | 84 | 78 | 6 | 0 | 6 of 84 (7.1%) |
| burst, 32 Sessions | 5 | 291 | 222 | 30 | 39 | 30 of 252 (11.9%) |
| burst, 64 Sessions | 3 | 317 | 115 | 59 | 143 | 59 of 174 (33.9%) |

Late lag (daemon completion minus send), per run, p50/p95/max ms, runs with late calls only: idle 2470/2655/2655, 3444/4268/4268; burst 32: 2753/2866/2866, 3137/4177/4177, 2611/2755/2755, 2624/2708/2708; burst 64: 4623/7766/7766, 9551/9889/12286, 2991/7295/8036. Runs with no late calls: idle run 2, burst-32 run 4. A lag under 2,500 ms (2,470, 2,611) is the client's abort firing before the daemon stamped its Record, so those calls were a few tens of ms past the deadline at the hook.

The daemon's `injections` counter and Record count therefore overstated hook deliveries by 6 of 84, 30 of 252 and 59 of 174. Overhead of a late completion: the daemon computed the whole Injection after the hook had left; up to the queue's 2,500 ms wait plus a compute that ran to 12.3 s (burst 64). The `ShedQueue` already skips requests that waited past the deadline (39 and 143 unrecorded above), so the late ones are those that started in time and computed too long.

Session-start is not measured: the sandbox runs with context injection off, where `/session/start` records nothing (`src/triggers/api.ts`, `isContextInjectionEnabled()`), so all 6, 160 and 192 session-start calls pair as unrecorded.

## Results: live store

2026-11-23 to 2026-11-30: 1,646 prompt-submit Records (1,121 non-empty); 285 timeout rows.

| Window | Matched | Control mean (10 shifts) | Excess over chance |
|---|---|---|---|
| 5 s | 34 | 10.5 | 23.5 |
| 15 s | 64 | 25.4 | 38.6 |
| 30 s | 83 | 41.9 | 41.1 |
| 60 s | 98 | 61.7 | 36.3 |

About 24 to 41 of 1,646 Records (1.4% to 2.5%) are late completions beyond chance; the join has no request id, so this is an estimate and the 60 s window is mostly chance.

Delivery-delay sweep, 509 scorable items the Session used (of 1,680 items with evidence files): first use came within the delay for 5 (1.0%) at 2.5 s, 23 (4.5%) at 5 s, 74 (14.5%) at 10 s, 160 (31.4%) at 30 s, 222 (43.6%) at 60 s. Items in the 98 candidate late Records were used 35 of 107 (32.7%), against 509 of 1,680 (30.3%) overall.

## Verdict

**Finding, no lever.** The daemon's Injection counts include responses the Agent never received: 7.1% idle (on a loaded host), 11.9% at 32 Sessions and 33.9% at 64 in the synthetic runs, 1.4% to 2.5% of the live Operator's prompt-submit Records. Delivering a late response would cost little usefulness at the lags seen in most runs (p50 2.5 to 4.6 s): 4.5% of used items were acted on within 5 s, 14.5% within 10 s; this is a proxy, not a reader score. A request id on the wire, or a hook-side delivery acknowledgement, would let `/diagnostics` separate the two; the live join says the overcount is small enough that it is not worth a production change now, and the issue forbids one.

**Not run.** A downstream reader scoring late text (no model calls; the moot sweep is a proxy over file use); a truly idle host (load never under 22.6); session-start with injection on; hook-side acknowledgement.

**Reproduce.** `npm run build && npm run eval:burst -- --runs 0 --instance 595` builds the seed; `npm run eval:late-completions -- --label idle --sessions 2 --prompt-every 2 --duration 90000 --runs 3`, `-- --label burst32 --sessions 32 --runs 5`, `-- --label burst64 --sessions 64 --runs 3`; `npm run eval:late-completions-live -- --window 15000`. Unit tests: `npx vitest run test/eval-late-completions.test.ts`.
