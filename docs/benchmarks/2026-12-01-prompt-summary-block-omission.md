# Prompt-submit Summary block omission (#598)

A prompt-overlap filter reduced the estimated token count by 13.95% but
removed two paths the Agent named in its next action. The filter fails the
visible-evidence screen. The broader hypothesis remains inconclusive.

## Paired screen

The control was the recorded prompt-submit Injection after decoding
XML entities. The treatment removed matched blocks in the dated Session
Summary format used by `renderWithSessionDecisions` and preserved other
decoded text, including the shared instruction header.

The screen applied the replay split function to the archive rows that
contained Injections, grouped by the archived project label. It read only
that archive-specific dev subset. Membership in the canonical replay dev
cohort was not checked. It paired each Injection with its typed prompt
and first subsequent Agent action in the same turn. The method and
thresholds were fixed before scoring this arm. A prior paragraph-based
parser probe was excluded because paragraphs can cut through a logical
block.

- Recognize a dated Session heading followed by consecutive decision
  bullets, then a blank line, another dated Session heading or the closing
  wrapper. A continuation after a blank line within a decision can be
  left behind, so the parser cannot verify that every match is complete.
- Keep every group when the typed prompt has fewer than three content
  words. Otherwise keep a group when it contains a file path named in the
  prompt or shares at least two distinct content words with it. The lexical
  screen uses ASCII letter-led tokens of at least four characters and a
  stoplist.
- Freeze literal substrings present in both the decoded control
  Injection and the Agent's next text or tool input. Mark slash-separated paths with
  filename extensions and qualification lines of at least 20 characters
  containing cues such as `unless` or `must`. The Agent action is used
  only to mark evidence.
- Stop this candidate on any evidence loss. A clean screen would warrant
  a paired task run with independently keyed decisions, qualifications
  and filenames.

The screen ran at `74ba4eaf` using the archived local transcript inventory
and `estimateTokens`. Character counts and token estimates are summed
on the decoded text.
The archive-specific holdout was not read.

| Measure | Count |
|---|---:|
| Dev Sessions read | 237 |
| Paired prompt-submit Injections | 843 |
| Injections with a recognizable Summary group | 219 |
| Injections changed | 120 |
| Summary-shaped blocks removed | 190 |
| Injections with exact evidence markers in the control | 32 |
| Injections that lost evidence markers | 2 |
| Paths lost | 2 |
| Qualification lines lost | 0 |
| Control characters | 1,029,902 |
| Treatment characters | 886,021 |
| Control estimated tokens | 343,586 |
| Treatment estimated tokens | 295,650 |

These are exact-match evidence markers, without semantic adjudication.
The Agent may have learned the paths elsewhere. The screen measured
neither causal task success nor stale and scope errors. There was no
production change.

**Retry if** a block selector preserves both kinds of evidence on a
fresh dev cohort. Then use independently keyed decisions to measure
task success, stale claims and scope errors in matched runs at the
same hook boundary.
