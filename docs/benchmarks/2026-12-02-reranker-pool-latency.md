# Reranker latency by candidate count (#604)

On the isolated AI machine, reranking 400-character narratives had
a p95 of 136.7 ms at 10 candidates, 262.7 ms at 20, and 405.4 ms at 30.
All measured requests finished within the Injection Gate's 1,000 ms
reranker cap.

## Method

The deployed reranker was Qwen3-Reranker-0.6B Q8 via llama.cpp and Vulkan
on Linux 7.0.0-31. Requests used the JSON shape from `prompt-rerank.ts`
at `99dae490`. Each document had a synthetic date, title, and either
100 or 400 characters of narrative. Within each round, the widths
used prefixes of the same document list and the same query.

The harness sent one warm-up request per configuration, then ran 20
measured rounds with a seeded shuffle of the six configurations in
each round. It sent one request at a time over loopback using a single
HTTP client and timed from request initiation through response-body
read. It checked that each response returned one finite score per index.
The p95 uses nearest rank.

The harness blocked new connections to the inference broker,
reranker, embedder, and ComfyUI ingress, waited for existing
connections to drain, then tightened the restrictions for the run. A loopback benchmark process ran under
a dedicated UID. Local and LAN probes confirmed that all five
protected ports rejected other clients. All five were reachable
again after cleanup.

## Results

| Narrative chars | Candidates | Samples | Median (ms) | p95 (ms) | Max (ms) |
|---:|---:|---:|---:|---:|---:|
| 100 | 10 | 20 | 95.0 | 96.9 | 98.8 |
| 100 | 20 | 20 | 179.3 | 188.7 | 189.0 |
| 100 | 30 | 20 | 273.8 | 288.9 | 290.8 |
| 400 | 10 | 20 | 134.0 | 136.7 | 163.2 |
| 400 | 20 | 20 | 258.7 | 262.7 | 270.2 |
| 400 | 30 | 20 | 391.6 | 405.4 | 406.8 |

The 120 samples cover isolated reranker timing. Full Injection
latency also includes network time, retrieval, queueing and rendering.
This run used synthetic data, so delivery benefit and the relative
frequency of capture and Recall misses remain unmeasured. The
[cohort preflight](./2026-12-01-gate-pool-retry-preflight.md) still
governs the #604 retry.
