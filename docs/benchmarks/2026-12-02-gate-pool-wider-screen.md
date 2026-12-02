# Gate-pool retry with a broader repeat screen

This development screen tested whether the archive could support a
capture-versus-Recall comparison for [#604](https://github.com/possiblyneal/agentmemory-sqlite/issues/604).
It produced 10 repeat turns with verified source chronology for a
synthetic replay. Neither saved checkpoint set contained any of the
nine target Sessions. The historical capture-versus-Recall question
remains inconclusive.

## Cohort

At baseline `c1baac08`, apply the existing Replay split to 376 Sessions
in the archived metadata. From the 227 development Sessions, screen
1,429 typed turns of at least four distinct content terms. Join a
turn to earlier turns from other Sessions of its project with at least
three shared terms and inverse-frequency-weighted cosine similarity of
at least 0.28. Give the blind reader at most four earlier candidates per
turn, in score order.

The first reader marked 38 of 108 later turns as potential repeats and
proposed 48 source pairs. A second blind rubric applied to those pairs
agreed on 18 pairs spanning 11 turns. Both passes used the local
`general-eval-b` profile. The second rubric rejected shared topics,
copied text, continuation requests and decisions that changed. It
checked the explicit scope and requirement in each statement. Verify
both typed timestamps against the raw transcripts and require the entire
source Session to end before the target turn. That left 17 source pairs
for 10 turns.

## Synthetic replay

For the 10 turns, reconstruct each pre-turn store using earlier completed
development Sessions of the project and the target Session's prefix.
Use synthetic Compression and BM25 with reranking disabled. The
reconstructed stores contained 7 to 40 other same-project Sessions.
All 10 contained an earlier statement from the verified pair by
construction. Public search returned one of those statements in the
top 10 for nine turns and at rank 13 for the remaining turn.

A second paired replay ran the prompt-context handler at widths 10 and
20. A loopback stub recorded each candidate list and returned zero for
every score. In eight of the 10 pairs, both widths sent a document that
matched the labelled source. The rank-13 document reached width 20
alone. The last turn had two eligible documents at both widths and
neither matched the labelled source. The two arms had the same imported
evidence counts, preceding Session counts, and public BM25 ranks.

Historical capture, delivery by the Gate and p95 hook latency remain
unmeasured. The broader screen had fewer than the 30
eligible repeats required for a paired pool trial, and the holdout stayed
sealed.

**Retry if** at least 30 verified repeat turns have compatible historical
pre-turn stores. Compare pool widths if Recall misses dominate.
See the [previous screen](./2026-12-02-recall-follow-through.md#labelling-repeated-instructions-for-the-gate-pool-comparison-604).
