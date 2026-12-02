# Session-start Insights omission (#612)

Omitting the Insights block reduced session-start Injection text by
18.9% across 40 archived dev checkpoints. The archived screen could
not measure decision loss. The result is inconclusive.

## Paired checks

Both arms used fork main `74ba4eaf` and Node 22.23.4. The experiment
ran the same block selection in both arms and removed the selected
Insights block only from the treatment output. A synthetic fixture
verified that a lower-ranked Summary did not fill the freed budget.
It also verified that a response with only Insights became empty and
one whose Insights were already over budget stayed unchanged.

Both arms passed the BM25 coding-life gate. Across that fixture's
three session-start probes, Recall was 0.813 and the mean
Injection size was 2,411 characters in each arm. The gate selected
no Insights, so it did not exercise the omission.

A separate probe ran the same session-start registrar against
read-only SQLite checkpoints from an older archive whose manifest
declares the dev split. All 40 checkpoint targets matched transcript
IDs in the archived corpus. The probe used a 2,000-token budget and
the archive completion date for recency. No provider calls ran and
the private replay holdout stayed sealed.

| Measure | Control | Treatment |
|---|---:|---:|
| Checkpoints with stored Insights | 35 | 35 |
| Injections with a selected Insights block | 16 | 0 |
| Selected Insight references | 72 | 0 |
| Total Injection characters | 166,737 | 135,230 |
| Total renderer-accounted tokens | 55,582 | 45,085 |

Every other selected reference matched in all 40 pairs. A lexical
screen required an earlier ingested same-project dev Session and a
matching prompt within the archive's 40-turn cap. It found no
eligible revisited decisions. The archive has no modern
`failedSummarizeCalls` count, and a completed frozen decision key was
unavailable locally.

**Retry if** a completed dev decision key can be paired with compatible
Insight-bearing checkpoints. Apply the ticket's fixed rule: a net
session-start decision loss of at most two with a passing gate
supports keeping the treatment. A loss of three is inconclusive.
A loss of four or more or a failed gate rejects it.
