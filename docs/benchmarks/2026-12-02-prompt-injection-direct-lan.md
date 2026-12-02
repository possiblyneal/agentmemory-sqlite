# Direct-LAN prompt-submit Injection latency (#604)

With the real reranker reached directly over the LAN, 80, 65 and 49 of
80 burst requests returned context by 2,500 ms at widths 10, 20 and
30, respectively. All 30 single requests met the deadline.

## Results

| Concurrent requests | Candidates | On-time Injections | Client deadlines | On-time p50 (ms) | On-time p95 (ms) |
|---:|---:|---:|---:|---:|---:|
| 1 | 10 | 10/10 | 0 | 228.3 | 299.3 |
| 1 | 20 | 10/10 | 0 | 357.1 | 492.8 |
| 1 | 30 | 10/10 | 0 | 488.5 | 502.4 |
| 8 | 10 | 80/80 | 0 | 1,119.6 | 1,931.5 |
| 8 | 20 | 65/80 | 15 | 1,412.6 | 2,478.4 |
| 8 | 30 | 49/80 | 31 | 1,483.7 | 2,465.8 |

Endpoint percentiles cover requests that returned nonempty context in
time. P95 uses nearest rank, which is the maximum for each set of ten
single requests. The missed-deadline counts include every other attempt.
The Injection Gate reported zero fallbacks.

The earlier SSH-relay run returned 77, 60 and 46 of 80 burst requests
in time at the same widths. Wider pools missed more deadlines in both
runs.

## Method

Reuse the three Linux sandbox builds from `43ecc9c7`, the same
20,000-Observation SQLite fixture, and the prompt and trial order from the
[SSH-relay run](./2026-12-02-prompt-injection-pool-latency.md). The local
stub preflight confirmed 10, 20 and 30 candidates reached the gate. The builds
then restarted from the seed with the deployed Qwen3 reranker's LAN URL.
Each width received one live warm-up, 10 single requests and ten bursts of
eight requests. Each request used a fresh Session ID. The benchmark timed
the full prompt-context HTTP response, with the 2,500 ms client deadline,
a 1,000 ms reranker cap and a 0.03 score floor.

The AI host blocked new connections to its five inference ports and
known container routes, waited for established host connections to drain,
and tightened the rules. The LAN exception was for the benchmark host's
address on the reranker port. On the benchmark host, an output rule allowed only the test
service's Linux cgroup to use that route. A separate service on the same
client host attempted to connect to the five ports and reached none.
Of the five ports, the test cgroup could reach only the reranker. A local
client on the AI host was also rejected on all five ports. The temporary tables
and expiry timers were removed afterward, and the separate client
verified access on all five ports.

## Scope

This measures a fixed synthetic workload on the direct LAN endpoint. It
excludes hook process startup and telemetry. The relay and direct-LAN
runs were performed separately on a shared daemon host, so differences
between them do not isolate the cost of the relay. The experiment does
not measure labelled fact delivery. The
[cohort preflight](./2026-12-01-gate-pool-retry-preflight.md) still governs
the paired delivery test for #604.
