# Prompt-submit Injection latency by candidate count (#604)

In ten bursts of eight requests, the 10-candidate gate returned 77 of
80 Injections within the 2,500 ms deadline. Width 20 returned 60 and
width 30 returned 46. All 30 single requests finished in time. The
benchmark used the AI machine's reranker while five inference ports
were blocked to other clients.

## Results

| Concurrent requests | Candidates | On-time Injections | Client deadlines | On-time p50 (ms) | On-time p95 (ms) | Reranker p95 (ms) |
|---:|---:|---:|---:|---:|---:|---:|
| 1 | 10 | 10/10 | 0 | 239.6 | 266.5 | 135.2 |
| 1 | 20 | 10/10 | 0 | 361.3 | 439.1 | 259.8 |
| 1 | 30 | 10/10 | 0 | 490.1 | 591.8 | 421.3 |
| 8 | 10 | 77/80 | 3 | 1,140.3 | 1,924.0 | 135.6 |
| 8 | 20 | 60/80 | 20 | 1,327.6 | 2,184.2 | 259.4 |
| 8 | 30 | 46/80 | 34 | 1,482.1 | 2,464.7 | 390.5 |

Endpoint percentiles include only responses that returned nonempty
context within the deadline. Widths 20 and 30 missed the deadline at
the 95th percentile of burst attempts. P95 uses nearest rank, so for
each set of ten single requests it is the maximum. Reranker p95
covers all 245 loopback calls started during the measured trials,
including calls whose clients timed out before the gate replied. The gate
reported zero fallbacks. In nine of the ten bursts,
width 10 returned all eight Injections. Each width-20 burst returned
six, and width-30 bursts returned four or five.

## Method

Build `43ecc9c7` once and make three sandbox copies. Replace only the
compiled `GATE_POOL` constant at widths 20 and 30. Each daemon starts
from the same SQLite snapshot of 20,000 synthetic Observations across
20 Sessions. The fixture uses the repository's `eval:burst` corpus
and 40 Observations written to match one benchmark prompt. Each
request uses a fresh Session ID. A local stub preflight confirmed
that the gate received the full candidate count at each width.

The client times posting to `/agentmemory/prompt-context` through
receipt of the full body, with the hook's 2,500 ms deadline. That
includes BM25 retrieval, queueing, reranking and rendering. The
daemon runs on Linux 6.12, 12 logical CPUs, Node 22.23.4, with no
embeddings or LLM. A local HTTP-to-SSH relay sends rerank requests
to the deployed Qwen3 reranker on the AI machine's loopback. The
endpoint timings include the relay. They exclude the hook process
startup and telemetry. The reranker cap is 1,000 ms and its score
floor is 0.03.

After one live warm-up per width, each of ten rounds sends one
single request and one eight-request burst per width. Width order
rotates between rounds, and single and burst order alternates.
The harness waits for the burst's active gate work to finish before
starting the next trial. The pre-run one-minute load averages were
1.45 on the daemon host and 0.00 on the AI host.

The harness blocked new access to the inference broker, reranker,
embedder and ComfyUI ingress, waited for established host connections
to drain, and tightened the rules before allowing the benchmark UID
to call the reranker. Local and LAN probes confirmed that the five
protected ports rejected other clients. Cleanup removed the temporary
rules and LAN probes verified access to all five ports.

## Scope

The synthetic prompt and one store give a latency screen for a fixed
workload. The daemon host was shared, and the SSH relay limits
comparison with direct LAN requests. This run did not measure
delivery of labelled facts. The [cohort preflight](./2026-12-01-gate-pool-retry-preflight.md)
still governs the paired delivery test for #604.
