# 2026-12-04 — Leaving trivial Sessions out of session start (#645)

**Verdict:** rejected. On the frozen corpus the candidate changed none of 40 session-start contexts, so the decision-recall rule could not move; on a copy of the live store it did not lower the rendered context (37,784 chars against 37,675 over 7 projects), because later Summaries refill the freed space.
**Candidate:** `isTinySummary(summary)` (`observationCount <= 4` and no modified files) and `if (summary && isTinySummary(summary)) continue;` in `mem::context`'s Summary loop (`src/functions/context.ts`, 8 insertions). Not merged; the diff is not committed.
**Base:** `f5739bcc` (main).

## 1. Source of the 4-or-fewer Sessions

Live store copied read-only (`VACUUM INTO`) on 2026-12-04: 1,503 Sessions have Observations; 528 of them have 4 or fewer. At least 219 (41%) of those 528 opened with a scripted prompt (first prompt starting `You are grading`, or `Reply with exactly`). The rest were not classified, so 41% is a lower bound on the scripted share, not an estimate of it. Counts differ from the ticket's (2,050 and 978) because the store changed between the ticket's read and this copy.

## 2. Decision-key arms on the frozen corpus

`eval:arm --archive <checkpoints> --startup-only --capture-startup` for `origin/main` and the candidate, 40 Sessions, instances 315 and 316, the key and checkpoints of the #612 startup arms (`failedProbes` 0 in both). `sessionStartChars` was 165,685 in both arms and 0 of 40 captured contexts differed. The archive's 40 Sessions, picked with `--min-turns 2`, carry no Summary the candidate skips. A paired decision score on identical contexts would be a tie by construction, so none was run.

## 3. Rendered context on a copy of the live store

One `POST /agentmemory/context` per project, throwaway daemons (one per build) on two copies of the store, gate off, session id `probe-<project>`. Characters of `context`:

| Project | main | candidate |
|---|---|---|
| agentmemory-sqlite | 5232 | 5232 |
| devex | 5202 | 5871 |
| medical-researcher | 4493 | 4493 |
| homelab | 5765 | 5765 |
| template | 5352 | 5680 |
| switchboard | 5962 | 5536 |
| glydr | 5669 | 5207 |
| **total** | **37675** | **37784** |

Skipping a Summary frees budget that the next Summary or block fills, so the context stays near the cap (as #421 and #612 found). One probe per project per build; characters, not tokens.

## Reading

The keep rule needed session-start tokens lower and a decision-recall loss of at most 2 items. The first is not met on the live copy and the second is not measurable on the frozen corpus. Where the 4-or-fewer Sessions come from is partly answered (at least 41% scripted); not capturing them is the cleaner lever.

## Reproduce

`tmp/645-arms.sh` (arms), `tmp/645-trace.cjs` (trace); both read the Operator's private data and stay under `tmp/`.
