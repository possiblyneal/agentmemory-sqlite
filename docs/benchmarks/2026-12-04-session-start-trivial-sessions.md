# 2026-12-04 — Leaving trivial Sessions out of session start (#645)

**Verdict:** rejected. On the frozen corpus the candidate changed none of 40 session-start contexts, so the decision-recall rule could not move; on a copy of the live store it did not lower the rendered context (37,784 chars against 37,675 over 7 projects), because later Summaries refill the freed space.
**Candidate:** `isTinySummary(summary)` (`observationCount <= 4` and no modified files) and `if (summary && isTinySummary(summary)) continue;` in `mem::context`'s Summary loop (`src/functions/context.ts`, 8 insertions). Not merged; its diff is below (the arm built it as `e7ee8117` on the local branch `eval-arm/t645-treatment`, not pushed).
**Base:** `f5739bcc` (main).

```diff
diff --git a/src/functions/context.ts b/src/functions/context.ts
index cee0bafa..1d7cafdd 100644
--- a/src/functions/context.ts
+++ b/src/functions/context.ts
@@ -30,6 +30,13 @@ import { CHARS_PER_TOKEN, estimateTokens } from "../utils/tokens.js";
 
 const MAX_SUMMARY_DECISIONS = 10;
 const MAX_SUMMARY_FILES = 10;
+const TINY_SUMMARY_OBSERVATIONS = 4;
+
+function isTinySummary(summary: SessionSummary): boolean {
+  return (
+    summary.observationCount <= TINY_SUMMARY_OBSERVATIONS && summary.filesModified.length === 0
+  );
+}
 
 function oneLine(s: string): string {
   return s.replace(/\s*\n+\s*/g, " ").trim();
@@ -327,6 +334,7 @@ export function registerContextFunction(
       const sessionsNeedingObs: number[] = [];
       for (let i = 0; i < sessions.length; i++) {
         const summary = summariesPerSession[i];
+        if (summary && isTinySummary(summary)) continue;
         if (summary) {
           const decisions = summary.keyDecisions
             .slice(0, MAX_SUMMARY_DECISIONS)
```

## 1. Source of the 4-or-fewer Sessions

Live store copied read-only (`VACUUM INTO`) on 2026-12-04: 2,046 Observation buckets, 977 of them with 4 or fewer, which matches the ticket's 2,050 and 978. 1,503 of the buckets have a Session record and 528 of those have 4 or fewer; the figures below cover only those 528, since the trace enumerates Session records. At least 219 (41%) of the 528 opened with a scripted prompt (first prompt starting `You are grading`, or `Reply with exactly`). The rest were not classified, so 41% is a lower bound over the 528, not an estimate for the 977.

## 2. Decision-key arms on the frozen corpus

`eval:arm --archive <checkpoints> --startup-only --capture-startup` for `origin/main` and the candidate, 40 Sessions, instances 315 and 316, the checkpoints of the #612 startup arms (`failedProbes` 0 in both; no decision key is passed under `--capture-startup`). `sessionStartChars` was 165,685 in both arms and 0 of 40 captured contexts differed. The archive's 40 Sessions, picked with `--min-turns 2`, carry no Summary the candidate skips. A paired decision score on identical contexts would be a tie by construction, so none was run.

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

The candidate let the freed budget refill, whereas the ticket's hypothesis says without refilling, so the verdict covers the refilling form; a no-refill form (budget lowered by the skipped Summary's tokens) was not tested.

The keep rule needed session-start tokens lower and a decision-recall loss of at most 2 items. The first is not met on the live copy and the second is not measurable on the frozen corpus. Where the 4-or-fewer Sessions come from is partly answered (at least 41% scripted); not capturing them is the cleaner lever.

## Reproduce

The arms are `eval:arm --ref <main or candidate> --label <name> --instance <315 or 316> --archive <checkpoints> --startup-only --capture-startup --root <frozen projects> --projects <the #612 list> --split dev --cap 1000 --min-turns 2 --max-prompts 40 --embeddings none` on instances 315 and 316 (README, Decision-key A/B arms). The trace and the live-copy probe read the Operator's private store; their scripts are not committed, and the probe was run by hand with `POST /agentmemory/context`.
