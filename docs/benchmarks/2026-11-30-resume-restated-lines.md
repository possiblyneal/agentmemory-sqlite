# 2026-11-30 — Skip restated lines in the resume Injection (#610, H11)

**Commit:** baseline `677679ed`; treatment arm `c85a2be3` (eval-side only, no production change)
**Bench:** `eval:resume-restated` (char side) and `eval:resume-probe` (paired probe), dev split
**Hardware:** local, Node v22
**Embeddings:** none
**LLM:** reader `claude-opus-5-5`, judge `claude-sonnet-5-5`, both through `claude -p`

## Headline

Rejected. Skipping the lines of the `SessionStart:resume` Injection that an earlier Injection since the last `compact_boundary` already carried removes about 25% of non-boilerplate resume chars, below the 35% threshold. On the 60-resume cohort the paired probe's net loss is 2 (pass bound) but invented progress rose 2 → 3, which `decideTreatment` rejects. Compute is negligible. Production Missed Injections were not measured.

## Criterion 1: does the resumed request still carry the earlier output

Yes, in `claude -p` (Claude Code 2.1.332). A request trace showed the resumed request carries the startup SessionStart output verbatim (39,648 chars) plus a separate `SessionStart:resume` Injection (6,341 chars). Interactive resume was not checked (no TTY).

## Char side

Boilerplate is the fixed text `src/functions/context.ts` emits: the fence open and close, `CONTEXT_PREFACE`, the `## Rules`, `## Lessons Learned`, `## Insights`, `## Semantic Facts` and `## Project Profile` headings with their instruction lines, the pinned-slot truncation marker, and blank lines. `## Session` headings and summary titles count as content. A line is restated when its trimmed text equals a trimmed line of any Injection since the last `compact_boundary`; chars are trimmed line lengths.

| Population | Resumes | All chars | Non-boilerplate chars | Removed | Share of non-boilerplate | Share of all | Emptied |
|---|---|---|---|---|---|---|---|
| all found (2,500 newest scanned) | 813 | 3,703,820 | 3,482,837 | 866,605 | 24.9% | 23.4% | 7 |
| dev, usable | 508 | 2,283,260 | 2,147,766 | 550,094 | 25.6% | 24.1% | 4 |
| cohort | 60 | 281,148 | 263,143 | 66,180 | 25.1% | 23.5% | 0 |

The ticket reported 42–43% over 379 resumes (37% of all chars). This scan does not reproduce it; the original script no longer exists, so the gap is unexplained.

## Paired probe (cohort of 60)

| Arm | Correct | Invented progress | Missed work |
|---|---|---|---|
| control | 14 | 2 | 33 |
| skip-restated | 12 | 3 | 34 |

Net loss 2, invented-progress rise 1, verdict reject. Candidates: 813 found, 521 in the dev split, 13 excluded, 60 probed.

## Cost and compute

| Item | Value |
|---|---|
| Reader | $30.125471 |
| Judge | $1.041996 |
| Total | $31.167467 |
| Treatment compute per resume, cohort | median 0.045 ms, p95 0.093 ms, max 0.104 ms |
| Treatment compute, all 813 found, max | 0.750 ms |
| Hook budget (`INJECT_TIMEOUT_MS`) | 2,500 ms |

### Reader pilot

The reader was chosen from a `--pilot` run: 5 dev-split resumes, control arm only, the same 5 for each reader, judge `claude-sonnet-5-5`. That run predates the streaming scan, so it drew from a smaller pool of 7 usable resumes. The Operator chose Opus.

| Reader | Reader input / output tokens | Reader cost | Judge cost | Wall time |
|---|---|---|---|---|
| `claude-sonnet-5-5` | 137,817 / 4,874 | $0.8766 | $0.0921 | 76.0 s |
| `claude-opus-5-5` | 137,804 / 7,442 | $1.8045 | $0.1012 | 97.8 s |

Input tokens count fresh, cache-written and cache-read input. Five resumes is a smoke check, not a quality comparison.

## Decision rule

Char drop at least 35% (fails: 25.1%) AND `decideTreatment` passes (fails: invented rise) AND compute fits (passes).

## Methodology

Cohort: the first 60 usable dev resumes ordered by sha256 of the resume id; holdout stays sealed. Settings: `--mention agentmemory- --newest 2500 --limit 60 --reader claude-opus-5-5`, label `h11-610`, reader tail 100,000 tokens. The reader sees only the arm's text, not the earlier Injections that the resumed context still holds, so the probe is pessimistic for the treatment. Private rows, verdicts and excerpts stay under `tmp/eval-resume-probe/`.

## Reproduce

```
npm run eval:resume-restated -- --mention agentmemory- --newest 2500 --limit 60
npm run eval:resume-probe -- --mention agentmemory- --newest 2500 --limit 60 --label h11-610 --reader claude-opus-5-5 --arms eval/runner/resume-restated.ts
```

## Notes

Production Missed Injections were not measured. The arm lives in `eval/runner/resume-restated.ts` and is tested in `test/eval-resume-restated.test.ts`.
