# Lessons lost to mismatched historical project identities (#597)

**Commit:** `ba53b0dc` plus this branch's runner
**Store:** a `VACUUM INTO` copy of the live store taken 2026-11-30 (read-only connection; the daemon was not touched), 689 Lessons (all live), 2,057 Sessions
**Cost:** no model, embedder or network call; under 10 s on 12 cores, Node 22.23.4

## Headline

6 of 689 live Lessons (0.9%) were unreachable from the repo that wrote them: all 6 are filed under `knowledge-base`, a name that repo's checkout no longer resolves to (it resolves to `knowledge-base-30002c`). In a disposable copy, moving them there raised the 6 Lessons found in the top 10 by their own situation text from 0 to 6, with 0 leaks. The loss is real but small, and one repo wide. No production change.

## Method

- **Unreachable.** `mem::lesson-recall` and `searchLessons` filter on the exact project string, so a Lesson under a name no Session of the repo uses is invisible to it whatever the query.
- **Eligible mismatch.** Lessons of project P move to its sibling `P-<6 hex>` only when every Session of P whose `cwd` still exists sits in a checkout whose own `git config remote.origin.url` hashes (`sha1`, 6 hex, as `disambiguate()` does) to that suffix, and `~/.agentmemory/project-names.json` shows the bare name claimed by a different origin. The stored project string is not the evidence; the checkout's git config is.
- **Move.** Applied to an in-memory copy only; the live store, the daemon and the repair script's `RENAMES` are unchanged.
- **Paired probe.** Per moved Lesson, the query is its own `context` (the situation it was saved for), asked as the project the repo resolves to now. Control is the store as it is; treatment is the copy with the move applied. The `context` text is indexed, so this is an upper bound on findability, not a measure of how often a real prompt matches.
- **Controls.** The same queries are asked as `knowledge-base` (the bare name, now claimed by another repo) and `knowledge-base-app` (a Session project of that other repo), and as each of the 22 other projects that hold Lessons. A moved Lesson must not appear in any of them after the move.

## Results

Copied from `npm run eval:lesson-identity -- --store tmp/exp597/store.sqlite` (`tmp/exp597/result.json`).

| Measure | Control | Treatment |
|---|---|---|
| Lessons of the repo findable under its current project, top 10 (of 6 queries) | 0 | 6 |
| Of those, rank 1 | 0 | 6 |
| Moved-Lesson hits seen by the same-name controls (`knowledge-base`, `knowledge-base-app`), 6 queries | 21 | 0 |
| Moved-Lesson hits in the 22 other projects | not applicable | 0 |
| Added to session start for the repo | 0 | 2,192 chars of `content` plus `context` for the 6 Lessons |

Other findings from the same read-only pass:

- 2 live Lessons sit under projects with no Session (`template-public-probe`, `urchin`). Nothing independent places them, so they are left as they are; `scripts/repair-lesson-projects.ts --db` still lists exactly these 2 and moves none.
- 23 projects hold Lessons; 21 of them have Sessions under their own name, and the 2 above have none.
- The repair script cannot fix this case: `knowledge-base` has 7 Sessions, so its planner treats the name as in use and skips it.

## Verdict

Finding, not a shipped lever. The loss exists and is repairable with a verified move, but it is 6 Lessons in one repo, and the cause is a bare name that a different repo later claimed in `project-names.json`, which the save-time guard (#377) does not catch because `knowledge-base` still has Sessions. Moving the 6 Lessons in the live store is the Operator's call; the runner prints the move and applies nothing.

## Limits

- n=6 Lessons in one repo; every figure above is that repo's.
- Own-context queries are not independent of the index text. They show reachability, not the share of real prompts that would have matched.
- Only checkouts that still exist can be verified. Most orca workspace `cwd` values are gone, so a mismatch visible only there is not counted.
- A Lesson whose Sessions were all in deleted checkouts cannot be verified and is never moved.

## Reproduce

```sh
git checkout <this branch>
npm ci
node -e 'const {DatabaseSync}=require("node:sqlite");new DatabaseSync("<live>.sqlite",{readOnly:true}).exec("VACUUM INTO \x27tmp/exp597/store.sqlite\x27")'
npm run eval:lesson-identity -- --store tmp/exp597/store.sqlite
```
