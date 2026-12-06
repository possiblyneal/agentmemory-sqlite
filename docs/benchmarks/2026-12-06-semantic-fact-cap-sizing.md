# Per-project cap on live Semantic Facts: offline sizing (#647)

Read-only sizing on `agentmemory-backup-20261206T084052Z.sqlite`, a backup copy of the live store, opened with `readOnly`. No delivery arm ran: neither #421's decision-key arms nor `eval:suite --tier fast` were run on a capped copy, so the Keep criteria on delivery and on Semantic Fact Recall are unmeasured. No provider calls, no holdout reads, no store writes.

## Store

| Measure | Value |
| --- | --- |
| `mem:semantic` rows | 48,945 (60,677,014 bytes of value text) |
| Live (`isLatest` not false) | 46,255, of which keyed 13,745 |
| Closed | 2,690 |

A Fact's project is its own `project` field, else the one project shared by every Session it cites. Of the 46,255 live Facts, 13,790 cite Sessions of more than one project and 4,441 resolve to none, so 18,231 (39.4%) have no single project. Only 28,024 live Facts sit in a named project (largest: `devex` 6,236, `homelab` 4,789, `agentmemory-sqlite` 4,230).

## Cap applied offline, by strength, over named projects only

"Chain" counts evicted Facts that a closed row names in `supersededBy`.

| Cap per project | Rows evicted | Value bytes removed | Keyed rows evicted | Chain rows evicted |
| --- | --- | --- | --- | --- |
| 4,000 | 3,255 | 4,059,130 | 1,012 | 88 |
| 2,000 | 9,836 | 12,148,279 | 3,523 | 364 |
| 1,000 | 16,282 | 20,028,656 | 5,871 | 607 |
| 500 | 21,012 | 25,663,146 | 8,527 | 880 |

Every cap tried evicts chain rows when strength alone orders eviction, which is #647's reject condition ("a Fact needed by a keyed supersession chain is evicted"). The 2026-12-04 sizing on an earlier copy (48,310 rows; issue comment on #647) skipped chain targets and still evicted 13,269 rows at a 4,000 cap and 37,716 at 500, so protecting them keeps the cap usable. Whether an evicted chain row is still needed was not checked here.

## Finding

A per-project cap cannot be applied to 39.4% of live Facts because they have no single project, so those stay unbounded. Over named projects a strength-ordered cap must skip supersession-chain targets. Strength is a weak eviction signal (quartiles 0.656 to 0.810 on the 2026-12-04 copy). The delivery arms are the remaining test and are not run.

## Reproduce

Open the backup read-only with `node:sqlite`, read `mem:sessions` for each Session's project, resolve each `mem:semantic` row as above, group live rows by project, sort each group by `strength` descending and count the rows past the cap. The script used is `tmp/cap-647/sim.mjs` (private scratch, not committed).
