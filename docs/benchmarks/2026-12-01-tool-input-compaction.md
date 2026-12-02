# Tool input compaction in Injections (#601)

The earlier title-only treatment lost Recall on the coding-life gate.
This follow-up tried a narrower renderer on both Injection surfaces.
The verdict remains inconclusive.

## Treatment and fixture checks

The control was fork main `74ba4eaf`. The treatment replaced a
single-field JSON object with its string value for Bash commands,
Glob and Grep patterns, and Read paths when the rendered text became
shorter. Session start kept its title and prompt submit added the
Observation title to each compacted fragment. Both surfaces kept any
following tool output. Other Observation input shapes and explicit
Memories kept their normal rendering. Startup block budget accounting
used the rendered text, so a smaller block could let another fit.

An end-to-end fixture confirmed that both Injection surfaces kept the
exact shell command and output and left a multi-field Read input
intact. The fixture's session-start response went from 1,215 to 1,199
characters and its prompt-submit response from 201 to 191 characters.

In the BM25 coding-life dev split, both arms scored Recall of 0.950
on 12 search probes, 0.625 on two session-start probes and 0.861 on
nine prompt-submit probes. Mean session-start Injection size went
from 2,356 to 2,290 characters. Mean prompt-submit size was 136 in
both arms. One session-start probe changed text size (4,712 to 4,580
characters) with the same recalled IDs and Recall score.

## Archived dev probes

Both arms used identical SQLite checkpoint seeds, BM25 only, the
Injection Gate off and up to 40 typed prompts per Session. The
checkpoint manifest identifies the 40 targets as dev. Probes ran
through the session-start and prompt-context endpoints without
provider calls. The private holdout stayed sealed.

| Measure | All Sessions | Typical projects |
|---|---:|---:|
| Sessions | 40 | 33 |
| Paired session-start probes | 40 | 33 |
| Paired prompt-submit probes | 337 | 258 |
| Changed attachments | 0 | 0 |
| Nonempty attachments per arm | 78 | 66 |
| Total characters per arm | 238,370 | 196,636 |
| Attachments with a lexical user-turn match per arm | 1 | 1 |
| Lexical decision items | 0 | 0 |
| Lexical correction items | 3 | 2 |
| Probe failures | 0 | 0 |

Earlier source Sessions for the lexical answer key had to be among
the archive's already ingested dev targets. Neither arm delivered
a lexical correction match. The whole-attachment user-turn match
is a proxy for used share. The archive had no affected attachments
or eligible decision items, so the screen could not test decision Recall
per character or establish non-regression on typical projects.

**Retry if** a matched dev cohort has both susceptible renders and
reachable frozen decision-key items. Compare decision Recall per
injected character and used share, and require no loss on typical
projects before testing holdout. The earlier
[title-only result](./2026-11-26-title-render-h07.md) still stands.
