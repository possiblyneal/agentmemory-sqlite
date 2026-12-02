# Gate-pool retry cohort preflight (#604)

The existing gate-pool result remains inconclusive. The archived typed
turns yielded three lexical candidates for cross-Session repetition.
The screen did not establish the labelled cohort required for a retry.

## Method

At `74ba4eaf`, group the archived typed extraction by Session ID and match
each ID to its transcript metadata. Resolve project from the checkout's
Git common directory where available, with the workspace or archive
project as a fallback. Apply the replay split to this archive cohort by project and score its
dev subset only.

Keep turns with at least seven distinct content tokens classified by the replay
helpers as a correction or a decision. Exclude pasted instructions
identified by the `AGENTS.md instructions for` marker. In each project,
compare each eligible turn with strictly earlier eligible turns in dev
Sessions already visited in first-turn order. This can miss predecessors
from overlapping Sessions. Count a normalized exact repeat after lowercasing,
Unicode normalization and whitespace collapse. Use `bearsOn` to count
later turns with at least one lexical match for manual labelling.

| Measure | Count |
|---|---:|
| Unique Sessions matched to metadata | 376 |
| Dev Sessions | 227 |
| Dev typed turns | 2,092 |
| Eligible correction or decision turns | 116 |
| Cross-Session lexical candidates | 3 |
| Normalized exact cross-Session repeats | 0 |

The heuristic can miss paraphrases. These counts do not estimate the
prevalence of genuine repeats. No store was queried and no pool-width
or latency comparison ran. The earlier probe labeled seven cases.
The correction-key scorecard reported 49 repeat prompts, but its
original key and matching checkpoints were absent from the local
artifact locations checked.

**Retry if** the frozen key and matching inputs are recovered, or
at least 30 cross-Session repeats are independently labelled. Run the
paired pool comparison only if Recall misses dominate that cohort.

Earlier evidence is in the [gate-pool probe](./2026-11-26-gate-pool-vs-capture.md)
and [correction-key scorecard](./2026-11-30-corrections-as-rules.md).
