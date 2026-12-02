# Lessons lost to mismatched historical project identities (#597)

**Commit:** `ba53b0dc` plus this branch's runner
**Store:** a `VACUUM INTO` copy of the live store taken 2026-11-30 (read-only connection; the daemon was not touched), 689 Lessons (all live), 2,057 Sessions
**Cost:** no model, embedder or network call; under 10 s on 12 cores, Node 22.23.4

## Headline

6 of 689 live Lessons (0.9%) were filed under `knowledge-base`. The surviving checkouts of Sessions with that project point to `knowledge-base-30002c`. Moving the six Lessons there in memory raised the number found in the top 10 by their own situation text from 0 to 6. Each queried Lesson was absent from its results across the 22 other projects checked after the move.

## Method

- **Unreachable.** `mem::lesson-recall` and `searchLessons` filter on the exact project string, so a Lesson under a name no Session of the repo uses is invisible to it whatever the query.
- **Eligible mismatch.** The runner uses surviving Session checkouts to infer a destination for all Lessons of project P. Each checkout must have the same Git origin, which must hash to a Session project's `P-<6 hex>` suffix (`sha1`, 6 hex, as `disambiguate()` does). The project-name registry must also show that a different origin claimed the bare name. This evidence is at project level.
- **Move.** The probe moves Lessons in memory only.
- **Paired probe.** The recorded run queried each Lesson's own indexed `context` against the destination project before and after the move. The current runner uses the indexed `content` when context is blank. The probe measures reachability for these queries. Real prompt match rates would require independent queries.
- **Controls.** The same-name controls counted all moved Lessons returned per query. The other-project check counted whether the Lesson used to form a query appeared in that query's results after the move.

## Results

Historical results from `npm run eval:lesson-identity -- --store tmp/exp597/store.sqlite`. The current runner prints the report path under `tmp/lesson-identity-*/`.

| Measure | Control | Treatment |
|---|---|---|
| Lessons of the repo findable under its current project, top 10 (of 6 queries) | 0 | 6 |
| Of those, rank 1 | 0 | 6 |
| Moved-Lesson hits seen by the same-name controls (`knowledge-base`, `knowledge-base-app`), 6 queries | 21 | 0 |
| Appearances of the queried Lesson in results for the 22 other projects | — | 0 |

The six moved rows contain 2,192 characters of `content` and `context`. The probe did not run session-start Injection.

Other findings from the same read-only pass:

- 2 live Lessons sit under projects with no Session (`template-public-probe`, `urchin`). Nothing independent places them, so they are left as they are; `scripts/repair-lesson-projects.ts --db` still lists exactly these 2 and moves none.
- 23 projects hold Lessons; 21 of them have Sessions under their own name, and the 2 above have none.
- The repair script cannot fix this case: `knowledge-base` has 7 Sessions, so its planner treats the name as in use and skips it.

## Verdict

The in-memory move recovered six Lessons on this probe. The save-time guard (#377) accepts `knowledge-base` because Sessions still use that name. The result supports checking project identity when a bare name has Sessions but surviving checkouts resolve to a sibling.

## Limits

- The Recall comparison covers six Lessons moved from one project.
- Surviving Session checkouts establish the likely project destination. The probe has no independent provenance for individual Lessons.
- Only checkouts that still exist can be verified. Most orca workspace `cwd` values are gone, so a mismatch visible only there is not counted.
- A Lesson whose Sessions were all in deleted checkouts cannot be verified and is never moved.

## Reproduce

```sh
git checkout <this branch>
npm ci
mkdir -p tmp/exp597
node -e 'const {DatabaseSync}=require("node:sqlite");new DatabaseSync("<live>.sqlite",{readOnly:true}).exec("VACUUM INTO \x27tmp/exp597/store.sqlite\x27")'
npm run eval:lesson-identity -- --store tmp/exp597/store.sqlite
```
