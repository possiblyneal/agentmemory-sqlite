# Recompression backlog scan

On 2026-12-02, two baseline and two paged-scan runs each read a fresh copy
of the same SQLite backup. Each run started a separate local sandbox with
providers disabled, waited for readiness, and made a dry-run recompression
request with a limit of 1,000 while polling `/livez` approximately every
50 ms. The arms ran baseline, paged, paged, baseline.

| Measurement | Baseline | Paged scan |
|---|---:|---:|
| Scan duration | 1.96–2.03 s | 2.28–2.43 s |
| `/livez` p95, range across runs | 48.7–67.0 ms | 6.7–7.9 ms |
| `/livez` maximum, range across runs | 251.9–326.2 ms | 10.8–11.2 ms |
| Failed polls | 0 | 0 |

Every run reported 9,862 parked, 38 quarantined and 1,000 selected entries.
Host load trended down during the runs, and two runs per arm are not enough
to establish a worst-case latency. The polling includes samples immediately
before a scan. The dry run makes no compression calls, so it cannot establish
provider throughput, latency during a real drain, or whether the live backlog
falls. Those remain to be measured for #629.
