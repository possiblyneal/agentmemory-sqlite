# Week-after Injection miss rate (#432)

The week beginning 2026-11-25 04:39 UTC had a prompt-submit miss rate of
15.3% by the same denominator used in the [earlier measurement](2026-11-18-prompt-submit-inject-wait.md),
up from 7.1%. Session start was 6.6%, down from 7.4%. This is an
observational comparison, not an estimate of the effect of the timeout
change: the workload and daemon also changed between the windows.

## Method

Count `prompt-submit` and `session-start` Injection records and matching
hook failures from 2026-11-25 04:39 UTC inclusive to 2026-12-02 04:39 UTC
exclusive. Read the daily SQLite backups and the live SQLite store read-only;
deduplicate records across copies by Injection ID. Count failures in the
local `missed-injections.jsonl` file. The earliest backup includes records
before the window, and the failure log begins before it. These checks do not
prove no records were lost before a backup or that the failure log captured
every failed hook.

| Hook | Daemon records | Missed | Miss reasons | Missed / (records + missed) | Earlier rate |
|---|---:|---:|---|---:|---:|
| Prompt submit | 1,300 | 235 | 235 timeouts | 15.3% | 7.1% |
| Session start | 732 | 52 | 52 timeouts | 6.6% | 7.4% |

The daemon can record an Injection after the hook has timed out. A greedy,
one-to-one timestamp match finds 19 prompt-submit and 7 session-start
failures followed by a same-hook record within two seconds. Removing those
candidate duplicates gives 15.5% and 6.7% respectively. The log lacks a
request identifier, so proximity is not proof of a match and may also miss
late completions beyond two seconds. The uncorrected figures are the
comparable lower-bound counts used by the earlier scorecard.

The measured session-start wait is 2,500 ms, deployed with #433; the prior
scorecard priced its former 1,500 ms wait and projected how many of its
timeouts the extra second might have recovered. These observations do not
isolate that cost or the cause of the remaining misses. The backup and boot
event-loop stalls described in #626 and #627 are possible contributors, but
this aggregate cannot attribute individual failures to them.
