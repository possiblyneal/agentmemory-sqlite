# agentmemory-evals

Recall benchmarks for agentmemory, scored on what each Injection puts in front of the Agent.

Four benches, run together by `eval:suite`:

- **coding-agent-life-v2** — in-house corpus of 22 fictional Claude Code Sessions across two projects (`shipctl`, a Rust CLI, and `ledger-api`, which shares filenames with it), with 38 hand-graded questions split by the path that would answer them. Runs offline in about 30 seconds.
- **LongMemEval** — public 500-question long-term memory benchmark over multi-session chat, search path only.
- **BEAM** — 100K and 500K long-conversation splits, scored on Recall alone from each question's `source_chat_ids` (`npm run eval:beam`).
- **PrecisionMemBench** — public 77-case benchmark asserting exactly which of 35 beliefs a search must and must not return; noise fails a case.
- **Replay** — the Operator's own Claude Code transcripts, replayed in order and scored per Goal line. Private; never published beyond aggregates.

`eval:supersession` runs on its own, outside the suite: it scores whether a newer, contradicting claim outranks the older one (see Supersession below).

## Paths

A question names the path it exercises, and each path is scored on its own:

| Path | What the eval calls | Scored |
|---|---|---|
| `search` | `POST /agentmemory/smart-search` with the question's `project` | top K Sessions |
| `session-start` | `POST /agentmemory/session/start` for a probe Session — what the session-start hook injects | the whole Injection |
| `prompt-submit` | the user prompt as the question — what `POST /agentmemory/prompt-context` returns for it, the per-prompt Injection | the whole Injection |
| `pre-compact` | `POST /agentmemory/context` at budget 1500 for a probe Session, as the pre-compact hook posts it | the whole Injection |

An Injection is text, so the runner maps it back to eval Sessions by finding each Observation's output in it.

## Metrics

- **recall** — gold Sessions returned over gold Sessions, answerable questions only.
- **precision** — gold Sessions over Sessions returned, averaged over every question. A near-miss costs precision even when the gold Session is also there; a no-answer question that returns anything scores 0.
- **no-answer clean** — share of no-answer questions (`goldSessionIds: []`) that returned nothing. Every path has some: a topic never worked on and, on search and prompt-submit, one project's work asked from the other project. `prompt-submit` adds bare acknowledgements (`yes`, `continue`), which should never inject.
- **hit** — gold in results for answerable questions, empty results for no-answer ones.
- **chars** — mean size of the Injection, the cost the Agent pays to read it.
- **first** and **max share** (pinned-rule questions only, the `=== Pinned rules ===` table and `rules` in `summary.json`) — the share of answerable questions whose Injection leads with a gold Session, and the largest share of the Injection's budget the `## Rules` block took (its estimated tokens over 2000 at session start, 1500 at pre-compact).

## Adapters

| Adapter | Backend | Paths | Needs |
|---|---|---|---|
| `agentmemory` | sandbox daemon, on-device embeddings | all | `npm run build`; the embedding model downloads from Hugging Face on the first sandbox run |
| `agentmemory-bm25` | sandbox daemon, no embeddings | all | `npm run build` |
| `grep` | tokenized substring match, project-filtered | search, prompt-submit | nothing |
| `random` | k Sessions drawn per question, seeded by question id | search, session-start, prompt-submit | nothing — the floor every path must beat |
| `vector` | OpenAI `text-embedding-3-small` + cosine | search | `OPENAI_API_KEY` (paid) |

## Sandbox

The `agentmemory` adapters start their own daemon (`runner/sandbox.ts`) and stop it when they finish. It runs `dist/cli.mjs --instance 3` (REST 3411) with:

- a store and a scratch `HOME` under `tmp/eval-sandbox/instance-3/`, deleted before and after the run, so neither your real `~/.agentmemory` store nor its `.env` is touched; the sandbox forwards only settings the launching shell set (below), never values a runner copied in from your `.env` (`hydratedKeys`, `src/hooks/_env.ts`), so a run does not depend on your live config; the `--llm` provider keys are the exception, as the runners that read the daemon's provider from the `.env` share it;
- the embedding model cached in `tmp/eval-sandbox/models/` (`AGENTMEMORY_MODEL_CACHE_DIR`), which outlives every instance, so only the first run ever downloads it and a replay checkpoint restore does not re-download it into its first search's latency;
- an environment built from scratch: `PATH`, the `HF_*` cache variables, `EMBEDDING_PROVIDER=local` unless the adapter is `agentmemory-bm25`, the shell's `EMBEDDING_PROVIDER`, `OPENAI_EMBEDDING_*` and `AGENTMEMORY_LOCAL_EMBEDDING_*` (model, dimensions) when set (not for `agentmemory-bm25`), and `RERANK_ENABLED` when the shell sets it (`RERANK_ENABLED=true npm run eval:coding-life` scores the cross-encoder reranker), and `AGENTMEMORY_MEMORY_CHUNKING` when the shell sets it (`eval:suite` records it in the run's config), and the graph settings `GRAPH_EXTRACTION_ENABLED`, `GRAPH_EXTRACTION_BATCH_SIZE`, `AGENTMEMORY_GRAPH_WEIGHT` and `AGENTMEMORY_GRAPH_LEG` when the shell sets them (without them every eval runs with graph extraction off). No LLM provider, so compression is synthetic and there are no summaries. Synthetic compression rates every Observation 5, so the runner writes each Observation's `importance` from `sessions.json` over the stored row (read back through `GET /observations`, merged through `POST /import`) and refuses to run unless the store ends up with more than one value;
- the Injection Gate (prompt-submit only) off (`AGENTMEMORY_PROMPT_RERANK=off`), so runs are BM25-only and never touch the network. To score the gate, set `AGENTMEMORY_PROMPT_RERANK_URL` in the shell (for example `AGENTMEMORY_PROMPT_RERANK_URL=http://ai.lan:9202/v1/rerank npm run eval:coding-life`); the sandbox then forwards `AGENTMEMORY_PROMPT_RERANK`, `_URL`, `_MIN` and `_TIMEOUT_MS` when set. Without the URL it ignores the other three. `npm run eval:gate` must stay BM25-only, so never set the URL for it;
- its log at `tmp/eval-sandbox/instance-3.log`.

A shell that sets `GRAPH_EXTRACTION_ENABLED=true` makes the `agentmemory` adapters build the entity graph (#420): after ingest the adapter waits for every captured Session's extraction watermark and for the graph rows to stop changing, calls `POST /graph/snapshot-rebuild` (a daemon that grew its graph live arms its read indexes only at a boot under 25,000 nodes or at a rebuild, so without it `HybridSearch` reads none of the graph), and prints `graph: {nodes, edges, obsNodes, indexesReady}`. `eval:coding-life --llm` gives that sandbox the shell's OpenAI-compatible provider with Compression synthetic, so the stop's Summary and graph extraction use the LLM, and the adapter waits for every captured Session's Summary first, which keeps an extraction-off arm searched with the same Summaries. Without `--llm` extraction is the heuristic pass alone. An `eval:coding-life --llm` run is not resumable: it is ~10 Sessions and an interrupted arm reruns from the start. `eval:longmemeval` has no `--llm`: each haystack Session is a `/remember`, which extracts one Memory per call, so an LLM graph there costs one broker call per haystack Session.

The run refuses to start if any of the instance's three ports (REST 3411, streams 3412, viewer 3413) is in use; pick another block with `--instance N`. On a stop the daemon gets 10 seconds to exit after SIGTERM before it is killed. To score a daemon you started yourself instead, pass `--base-url http://localhost:PORT` (or set `AGENTMEMORY_BASE_URL`) — the runner then ingests into that store, so point it at a throwaway one. `npm run eval:gate` ignores both and always starts a fresh sandbox.

## Quickstart

### coding-agent-life-v2

```sh
npm run build
npm run eval:coding-life                      # agentmemory, agentmemory-bm25, grep, random
npm run eval:coding-life -- --adapters grep   # no daemon
```

### CI gate

```sh
npm run build
npm run eval:gate
```

Runs the adapters named in `baselines/coding-agent-life-v2.json` (today `agentmemory-bm25`) and compares recall, precision and no-answer clean per path against the recorded numbers. Any metric more than `tolerance` (0.02) below its baseline fails the run with a per-metric diff:

```text
FAIL agentmemory-bm25/search          recall        baseline 0.969  got 0.156  -0.813
```

The baseline also carries `latencyCeilingMs`, a per-adapter, per-path maximum for the p95 Injection latency: 500 ms for `prompt-submit` and `session-start` (and `pre-compact` in `baselines/pinned-rules.json`), none for `search`. 500 ms was set as the hooks' then 1500 ms `INJECT_TIMEOUT_MS` minus the Injection Gate's 1000 ms reranker cap; the hooks now wait 2500 ms, so it leaves 1000 ms of margin. Tolerance does not apply. The gate prints each gated path's p95, ceiling and margin, and fails when the p95 is over the ceiling or the path is missing from the run; p95 is nearest-rank, so on the 15 and 3 questions of those paths it is the slowest question.

```text
FAIL agentmemory-bm25/prompt-submit   p95 620ms  ceiling 500ms  margin -120ms
```

Search is gated on all three metrics. smart-search drops hybrid hits below a relevance floor (BM25 of at least 3.5 and half the best match, or a cosine of at least 0.3 on a hit BM25 also matched), so an off-topic query can return nothing. Search no-answer clean is 0.25, not 1: three of its four no-answer questions still have a lexical match above the floor (best BM25 3.9, 4.9 and 6.4), and gold Sessions score as low as 3.8, so a floor high enough to clear them (4.0 clears only the first) costs search recall.

CI runs it on the ubuntu / Node 22 leg. The gate is BM25-only so CI never downloads the embedding model and needs no network beyond `npm ci`; the on-device embedding stack is still measured by `npm run eval:coding-life`. A PR that changes these numbers on purpose updates the baseline file in the same PR and says why. One question gained or lost on a path moves recall by at least 0.05, so the tolerance only absorbs rounding.

### Pinned rules

```sh
npm run build
npm run eval:coding-life -- --data eval/data/pinned-rules --adapters agentmemory-bm25,agentmemory
npm run eval:gate:rules                       # CI: baselines/pinned-rules.json
```

`data/pinned-rules/` measures whether a `type: "rule"` Memory reaches the Agent through the `## Rules` block (`buildRulebook`, `src/functions/context.ts`) at session start and at pre-compact. It holds two projects of work Sessions, each with more Sessions than either budget fits, and three content-only Sessions that carry `"memoryType": "rule"`, which the runner saves through `POST /agentmemory/remember` as that type:

- **`rule-buried`** (#290 F3, a rule delivered but buried) — `tidepool` states its rule on the first day and works eight more Sessions; the rule must still be in the Injection although its day's work no longer fits.
- **`rule-amended`** (#290 F2, the stale rule followed) — `kelpie` states an exact-pin rule, then replaces it with a caret-range rule four days later; the gold is the newer rule only, so the stale one costs precision, and **first** says whether the newer one leads.
- a project never worked on, at each path, which must inject nothing.

It is a corpus of its own because its Sessions would shift BM25 scores for the coding-agent-life-v2 questions. `eval:gate:rules` gates recall and no-answer clean and the 500 ms p95 ceilings for both paths; precision is not gated, because with the rule as the only gold it counts how many work Sessions the budget fits. CI runs it after `eval:gate`, on the same leg. The share assumes the default session-start budget of 2000: against a live daemon (`--base-url`) with a changed `TOKEN_BUDGET`, session start is still reported against 2000. With six questions the dev split leaves only some of them, so the published numbers come from `--split all`.

### LongMemEval `_s` (public, 278MB download)

```sh
mkdir -p ~/datasets/longmemeval
curl -Lo ~/datasets/longmemeval/longmemeval_s.json \
  https://huggingface.co/datasets/xiaowu0162/longmemeval/resolve/main/longmemeval_s

LONGMEMEVAL_PATH=~/datasets/longmemeval/longmemeval_s.json \
  npm run eval:longmemeval -- --adapters grep,agentmemory --stratify 10
```

The `agentmemory` adapter starts a fresh sandbox per question there, since every question brings its own haystack, and dates each stored Session by its `haystack_dates` entry, so a query that names a date can match it.

### DolphinBench (public, 3.2MB download, run once)

```sh
D=~/datasets/dolphinbench
for f in facts/train messages/train tests/test; do
  mkdir -p $D/$(dirname $f)
  curl -Lo $D/$f.parquet https://huggingface.co/datasets/mem0ai/dolphinbench/resolve/main/$f.parquet
done

DOLPHINBENCH_PATH=$D npm run eval:dolphinbench -- --instance 21
```

A retrieval-only derivative of Mem0's benchmark (Apache-2.0; never commit the data): no answerer, no judge, and not comparable with Mem0's published scores. Each test's `request` is the query, and the gold is every message in `source_message_ids` of the facts the test requires. `runner/dolphinbench-load.ts` turns each persona's whole history into one Session per message, ingested as a prompt Observation. The runner ingests a persona once, queries all its tests against that store, runs Alex first, and scores each adapter on `search` and `prompt-submit` (`--paths`; `vector` only does search and needs an OpenAI key, so it is opt-in through `--adapters`). It splits through `selectSplit("dolphinbench", ...)` by persona, so it scores the dev share unless the holdout is named. It needs Node >=22.15 (zstd parquet through `node:zlib`). About 500K tokens per persona, and ingestion takes 20 to 30 minutes each, so it is a one-off, outside every tier.

### BEAM (public, 100K and 500K splits, retrieval only)

BEAM (arXiv 2510.27246) is scored on Recall alone: no answerer, no judge. Each probing question's `source_chat_ids` are the gold; abstention has none and is skipped, as is any probe without ids. The dataset is CC-BY-SA-4.0 (share-alike), so it is fetched into the gitignored, shared `tmp/datasets/beam/` and never committed. Fetch each split as one datasets-server page (about 15 MB and 90 MB):

```sh
mkdir -p /path/to/repo/tmp/datasets/beam && cd /path/to/repo/tmp/datasets/beam
for s in 100K 500K; do
  curl -so $s.json "https://datasets-server.huggingface.co/rows?dataset=Mohammadta/BEAM&config=default&split=$s&offset=0&length=100"
done

BEAM_PATH=/path/to/repo/tmp/datasets/beam npm run eval:beam -- --size 100K --adapters grep,agentmemory-bm25
```

`beam-load.ts` turns a conversation into one Session per Turn (a user message and the replies to it, dated by its batch's `time_anchor`), because a batch is 60 to 100 messages and `k=15` over 3 to 10 batches would return the whole chat. A chat id maps to the Turn that holds it. The `agentmemory` adapter ingests one conversation once and answers all its Questions from that sandbox, rather than one sandbox per question. `type` is the BEAM ability; `--k` (default 15, the paper's best budget, §5) is the primary cut and `--sweep` (default 5,10,20) rescoring the same retrieval at other cuts. `--conversations N` samples every Nth conversation, for a split too slow to run whole (the `agentmemory` adapter embeds each Turn, about 6 s per Turn on a loaded machine). `--split` works as for the other runners, and `--out` receives `scores.ndjson`, `ingest.ndjson` and `summary.json`.

### Suite: iterate without overfitting

```sh
export LONGMEMEVAL_PATH=~/datasets/longmemeval/longmemeval_s.json
npm run eval:suite -- --tier fast --label base             # once, on the commit you start from
npm run eval:suite -- --tier fast --label try1 --against base
```

`runner/suite.ts` builds, then runs every bench of the tier at once on its own sandbox instances (coding-life 3, PrecisionMemBench 4, LongMemEval 10-12, replay 9), and writes `tmp/eval-suite/<label>-<tier>/`: `meta.json` (commit, dirty, Recall config, per-bench seconds and exit code), `summary.json`, one directory and `.log` per bench, and `compare-<label>.json` under `--against`. The label defaults to the short commit, with `-dirty` for an uncommitted tree.

| Tier | Benches | Wall clock |
|---|---|---|
| `fast` | coding-life (`agentmemory` adapter), PrecisionMemBench, LongMemEval (4 per type) | ~2 min |
| `full` | the above with LongMemEval at 20 per type, plus replay of `AGENTMEMORY_EVAL_REPLAY_PROJECTS` | ~30 min, replay-bound |

`--against` compares item by item with a seeded paired bootstrap (2000 resamples) over the items both runs scored, widening each interval to 1 − 0.05/m for the m metrics compared (Bonferroni). It names any Recall config that differs between them, and calls each metric `better`, `worse` or `≈`. It exits 1 when any metric is `worse` or a bench failed. A replay metric pools over Sessions, so a long Session weighs more; `leakShare` and `charsPerUsedItem` are better lower. The interval covers item sampling, not rerun noise: with local embeddings and the reranker off, a rerun of one commit scores identically. A `--label` that would overwrite the `--against` run is refused.

Every bench is split by a salted hash of the item id, 40% to a holdout within each group (question path, case category, LongMemEval type, project), in `runner/split.ts`; a group of one stays in dev. Every runner scores the dev share unless told otherwise. The holdout is sealed: `--split holdout` and `--split all` (every item, as a published scorecard needs) are refused unless `AGENTMEMORY_EVAL_HOLDOUT` names the look, and the runner appends that name, bench and commit to the committed `holdout-ledger.ndjson` before it scores anything. `eval:suite --holdout` sets it to the run label and takes the larger LongMemEval sample; for a one-off, `AGENTMEMORY_EVAL_HOLDOUT=scorecard-<date> npm run eval:coding-life -- --split all`. Tune on dev, look at the holdout once per change worth shipping, and compare holdout runs only with holdout runs (`--holdout --against base` reads `base-<tier>-holdout`). Holdout per-item files exist for that paired comparison; read the summary, not the items. Never change the salt or the share: the new holdout would hold items already tuned on. Replay imports every Session whichever split runs but probes only the split's, and probing writes Session and Injection rows, so its dev and holdout stores differ. The CI gate scores every question and never splits.

### PrecisionMemBench

```sh
npm run build && npm run eval:pmb -- --split dev
```

`runner/pmb.ts` stores each of the 35 seed beliefs with one `/remember` under its user as the project, then runs each of the 77 cases through `smart-search` (project = the case's user, limit = its belief budget, 20 by default). `runner/pmb-score.ts` ports upstream's scoring: pinned facts, open questions and the persona prelude come from the seed, so only `relevantBeliefs` measures the daemon. `activePass` counts the 43 cases that need the right beliefs back; 34 cases pass when nothing comes back, which is why a precision miss (an extra belief) fails a case. Fixtures and license: `data/precisionmembench/`.

### Supersession

```sh
npm run build && npm run eval:supersession -- --instance N
```

`runner/supersession.ts` scores the stale-first rate: when a newer claim contradicts an older one, how often the older one leads in what the surface returns. The cells are the ones in `docs/supersession.md`: record kind (Memory restated, contradicted or replaced by `mem::evolve`; Semantic Fact; Lesson; Insight; Session Summary decision; Observation) by surface (`smart-search`, `context`, `prompt-context`). `runner/supersession-cases.ts` gives each cell eight lexical pairs (tabs/spaces, yarn/pnpm, jest/vitest, ...), each case in its own project. Rows that have no write route (Semantic Facts, Insights, Observations, Session Summaries) are written into the store file before the daemon boots, dated 50 and 10 days before the run; Memories and Lessons go through `/remember`, `/evolve` and `/lessons`, so their save-time supersession runs. `runner/supersession-score.ts` finds each claim by its stored text and classifies a case as `stale-first` (stale leads or is alone), `fresh-first`, `stale-hidden` (only the newer came back) or `neither`; the rate is `stale-first` over cases where a claim came back, per cell and rolled up per kind and surface.

It runs BM25-only by default (`--embeddings local` adds vectors), is not part of `eval:suite`, and takes `--split dev` unless the holdout is named through `AGENTMEMORY_EVAL_HOLDOUT`, like every runner. `--instance` defaults to 5; give each concurrent run its own.

### Lesson crowding

`npx tsx eval/lesson-crowding.ts <source-root>` runs both Lesson search paths against a synthetic corpus: the relevant `target` Lesson is in `/app`, and 200 higher-scoring Lessons belong to `/other`. It prints the expected and returned IDs and a hit indicator for each path. The optional source root defaults to the current checkout; for a baseline, extract that revision's `src/` into a directory under `tmp/` and pass that directory. Run from a checkout with dependencies installed. This tests a specific starvation case, not general Recall quality; it uses no live data or daemon.

### Session burst (#400)

```sh
npm run build && npm run eval:burst -- --label main --runs 5
```

`runner/burst.ts` measures what a burst of Sessions opening together does to the Injections the hooks wait for. It seeds a throwaway daemon with `--observations` (default 20,000) post-tool-use Observations of this repository's own text across 12 Sessions of one project, saves the store as `tmp/eval-burst/seed-<N>.sqlite` (built once, reused), then per run restarts a daemon from a copy and starts `--sessions` (default 32) virtual Sessions inside `--spread` ms (2,000): each posts `session/start`, types its first prompt 1 to 3 s later, then does a tool call every `--think` ms (3,000, jittered) and a prompt every 8th call for `--duration` ms (30,000). `/livez` is polled every 50 ms beside it. Calls carry the hooks' 2,500 ms deadline: one unanswered by then counts as late and is abandoned by the client, as a hook abandons it. Per run it reports first-prompt Injections in time, their p50/p95/max (a late call reads as the deadline), session-start in time, later-prompt p95, `/livez` max, and the host's 1-minute load average before the run; each run is saved as `tmp/eval-burst/<label>/run-<n>.json` and a rerun skips finished ones.

`--cli <path>` runs another build's `cli.mjs` (copy `dist/` aside before building the change, to compare two builds in one session); `--instance` (default 47, at most 50) picks the port block; `--max-load` (default 3) makes a run wait up to 10 minutes for the host's load to fall, and the load is recorded when it does not. Latency is host-sensitive: compare builds only with runs interleaved or back to back at similar load. Not part of `eval:suite` or CI.


### Late completions (#595)

```sh
npm run build && npm run eval:burst -- --runs 0 --instance 595   # builds tmp/eval-burst/seed-20000.sqlite
npm run eval:late-completions -- --label burst32 --sessions 32 --runs 5
npm run eval:late-completions-live -- --window 15000
```

`runner/late-completions.ts` runs the burst workload with a client-side request id on each hook call, reads the daemon's Injection Records back per Session and pairs them, counting prompt-submit calls the hook abandoned at `INJECT_TIMEOUT_MS` that the daemon still recorded (`late`), against those it never recorded (shed). Session-start is not paired: the sandbox runs with injection off. Runs are saved as `tmp/eval-late-completions/<label>/run-<n>.json` and a rerun skips finished ones. `runner/late-completions-live.ts` joins a read-only copy of the live store (`tmp/595/live-copy.sqlite`, made with `VACUUM INTO`) to `~/.agentmemory/missed-injections.jsonl` by time against shifted controls and sweeps the delay at which a late text would arrive. Its output is aggregates only.
### Fold drift

`npm run eval:fold-drift -- --store <replay checkpoint .sqlite> (--sessions id,... | --longest N) [--batch N]` measures whether folding new Observations into a Session Summary (`FOLD_SYSTEM`) loses decisions. Per Session it runs the daemon's own `mem::summarize` twice over a throwaway in-memory store: once over all Observations, and once as a sequence of growing prefixes, `--batch` Observations apart (default 50), so every step after the first folds into the previous Summary. Stop boundaries are not recorded on stored Observations, so batches are fixed-size. It reports decisions after the full pass, after the fold sequence, and full-pass decisions that no fold-sequence decision matches: by normalized exact text, and by word-set Jaccard >= 0.5 as a looser view; and, summed over every fold, the previous step's decisions that the fold's output no longer holds (`dropped-by-folds`, same two matches; drop events, so one decision can count more than once), and the same for steps that fell back (`dropped-by-fallbacks`). A live Session folds once per Stop, which in long Sessions comes every 10 to 30 Observations, so `--batch 20` approximates it. `eval:replay --llm` never folds: it awaits one `/summarize` per Session. `--llm-summary` folds as a live Session does (below). To score a fold change against replay, write each arm's fold-sequence Summaries (`foldedSummary` in the output) into copies of a checkpoint store and probe each copy with `--from-checkpoints`. A step whose fold reply was empty, unparseable or held no decisions over a prior that had some, or whose fold prompt did not fit one chunk, falls back to a full summarize; it is counted under `fallbacks`, not `folds`. `missing(judged)` counts full-pass decisions that the decision judge (`createJudge`, the same verdict cache `eval:replay` uses) finds the final fold-sequence list does not deliver, a paraphrase counting as delivered; the lexical counts stay beside it. `--decision-key <path>` (a `decision-key.json`, above) also labels each key decision whose origin Session is one examined: `kept` (the final fold list delivers it), `dropped-by-fold` or `dropped-by-fallback` by the first step that held it and then did not (one only the full pass held is charged to the last step), or `never-captured` (no list delivers it, or only the full pass does and the sequence had a single step, so no fold ran). Every step's decision list and kind (`first`, `fold`, `fallback`) is in `steps` of the JSON. A Session that throws is listed under `failed` and the run continues. The provider is the daemon's own (`~/.agentmemory/.env`), so it spends real LLM calls; run it deliberately. Output goes to `tmp/eval-fold-drift/*.json`, which quotes private Observations and is never committed, and records the `llm` (model and endpoint, no credentials) it ran on. `npm run eval:fold-drift -- --rescore <output.json> --sessions id,... --decision-key <path> [--batch N] [--store <sqlite>]` scores a previous output instead of re-summarizing: for each key decision of the requested Sessions it asks the judge (cached verdicts reused; only a new decision or list costs an LLM call) whether the stored one-pass list and the stored final folded list deliver it, and prints per Session and in total `in-one-pass`, `in-folded` and `never-captured` (in neither list, the scorecard's definition; the stored file has no per-step lists, so the four fold labels are not available). It makes no summarize call and writes `tmp/eval-fold-drift/rescore-*.json`, which records the stored run's `store`, `batch` and `llm` and the `decisionKey` path it was scored against. It refuses, naming the difference, a `--batch` (default 50, so pass the stored run's), a `--store`, a requested Session the stored run lacks, or a model or endpoint that differs from what the stored run recorded; a requested set that is a strict subset of the stored Sessions is scored as asked. A baseline is valid only for the same store, Sessions, batch, model and broker profile settings. See Stopping and resuming below. The logic is `eval/runner/fold-drift-core.ts`, tested with a fake provider in `test/fold-drift.test.ts`.

**Stopping and resuming (`--resume`).** Each Session's result is appended to `tmp/eval-fold-drift/<timestamp>[-screen].ndjson` the moment it finishes (first line: the run's store, batch, mode, Session list, decision-key path and `llm` profile); the final `<timestamp>[-screen].json` is written from it at the end. A run killed at any point loses at most the Session in progress. `--resume tmp/eval-fold-drift/<stem>.ndjson` with the same `--store`, Session selection, `--batch` and mode (`--one-pass` or not) skips the Sessions in the file, runs the rest, appends to the same file and writes `<stem>.json` with the same Sessions in the same order and the same totals as an uninterrupted run. A half-written last line is a Session cut off and reruns from its start; a Session recorded as failed is not finished and reruns. A resume whose store, batch, mode, Session set, decision-key path or `llm` profile differs from the file's header is refused, naming each difference. The logic is `eval/runner/fold-drift-resume.ts`, tested in `test/fold-drift-resume.test.ts`.

**Screening (`--one-pass`).** Runs only the one-pass `mem::summarize` per Session, no fold sequence, so an arm costs about a third of a full run's summarize calls. With `--decision-key` each key decision of an examined Session is labelled `captured` (the one-pass list delivers it, by the decision judge) or `never-captured` (it does not). Console rows and the totals line start with `[screen: one-pass only]`, and the JSON (`tmp/eval-fold-drift/*-screen.json`) carries `"mode": "screen"` and none of the fold fields, so a screen is never read as a fold-drift result. Screening's `never-captured` means not delivered by the one-pass list. The full run's `never-captured` and the stored-output re-score's in-neither (in neither the one-pass nor the final folded list, the scorecard's definition) are subsets of it: a decision the fold sequence recovers is `never-captured` in a screen and `kept` in a full run. So a screen count is an upper bound on in-neither, and it compares with a baseline's in-neither count only as "no more than"; compare two arms' screens with each other, or with the baseline's not-in-one-pass count.

**Early stop (`--baseline <output.json> [--threshold N]`, default 10).** For an arm's run against a baseline: the baseline is a fold-drift output (scored against `--decision-key` with cached verdicts, as `--rescore` does) or a `--rescore` output, and the selected Sessions must all be in it. A `--rescore` output is refused, naming the difference, when its store, batch or `llm` differs from this run's or when it was scored against another `--decision-key` path. Sessions run in descending order of the baseline's never-captured count (ties keep the selection order); the header records that order, the baseline path and the threshold, and `--resume` refuses a file whose baseline, threshold or Session order differs. The arm's gain is the baseline's count minus the arm's count summed over finished Sessions; it clears at gain >= N, and a shortfall, a tie at N-1 included, stays with the baseline (#355). After each Session the run stops when the verdict can no longer change: `cleared` when the gain still reaches N if every unfinished Session came out as badly as it can (an arm count is at most the Session's key decisions, so each loses at most the key decisions the baseline captured), `unreachable` when the gain plus the unfinished Sessions' baseline counts is below N. A resumed run re-evaluates the finished Sessions in order and stops where an uninterrupted run would. In `--one-pass` mode the arm's count is its screen `never-captured` and the baseline's is its not-in-one-pass count (key decisions minus those the one-pass list delivers), the like-for-like scale; a full run's count is its key decisions in neither the one-pass list nor the final folded list (not `kept` and not delivered by the one pass), compared with the baseline's in-neither, so a decision a fold held and the last step dropped counts alike on both sides. The output JSON carries `stoppedEarly`, `stopReason`, `gain`, `threshold`, `verdict` (`cleared`, `not cleared`, or `undecided` when a Session failed and no stop decided the verdict, since a failed Session's outcome could still change it), `baseline`, `skipped` (Sessions never run) and `failed` (ids of Sessions that threw), and the console prints the same line. A ledger row for an early-stopped arm says "stopped early after K of N Sessions (cleared|unreachable, gain G vs +T)" and links the scorecard; a run that stopped early is a partial measurement, so its totals cover only the Sessions run. The logic is `eval/runner/fold-drift-stop.ts`, tested in `test/fold-drift-stop.test.ts` and, with `--resume`, `test/fold-drift-resume.test.ts`.

Screen-then-fold workflow for an A/B: (1) screen every arm with `--one-pass --decision-key <path>` over the same store, Sessions and `--batch`; (2) reject an arm whose screen does not beat the baseline's one-pass capture; (3) run the winning arm in full mode (no `--one-pass`) to catch a capture gain lost to folding, and compare that with the baseline's full or re-scored result.

### Replay (the Operator's own transcripts)

```sh
npm run build
npm run eval:replay -- --projects=-home-neal-code-homelab,-home-neal-orca-workspaces-homelab-eel,-home-neal-code-glydr --cap 40
```

`runner/replay.ts` replays real Claude Code Sessions from `~/.claude/projects/<dir>/*.jsonl` (read-only) in start-time order, all projects interleaved, into one throwaway daemon. It is not part of CI and not published: the data is private. Before it ingests Session k it probes what the Agent would have been given, against a store holding only Sessions 1..k-1:

- `session/start` with the Session's real id, cwd and project, so the session-start Injection and the per-Session dedupe of later Injections behave as in a live Session;
- `prompt-context` for each real human prompt (the per-prompt Injection), and `smart-search` (top 5, project-scoped) for the same prompt as a query-driven baseline;

then ingests Session k through `/agentmemory/replay/import-jsonl`, the path `agentmemory import-jsonl` uses, naming the project explicitly (below). What each probe delivered is read back from `GET /agentmemory/injections` (the daemon's own record of the Injected Memories), not guessed from the text.

Flags: `--projects=a,b` (directory names under `~/.claude/projects`; use `=` because they start with `-`), `--cap N` (Sessions per resolved project, earliest first, default 40), `--min-turns N` (default 2; drops the one-prompt automated `claude -p` runs that otherwise dominate), `--keyed-only` (replays only the scored Sessions with a non-empty answer key and the earlier Sessions their key items name, after the split is drawn; it saves the broker time a keyless Session costs under `--llm`, but the store holds fewer distractors, so compare it only with another `--keyed-only` run), `--save-checkpoints` (imports without probing and saves a copy of the store under `<out>/checkpoints/` wherever a scored Session would be probed, with a `manifest.json`, and its LLM metrics in `checkpoints/run.json` in place of a `summary.json`; it refuses an `--out` that already holds a manifest unless `--resume`), `--resume` (with `--save-checkpoints` only: continues an interrupted save pass in the same `--out` from its manifest's last sound checkpoint (each is fsynced before the manifest lists it, and `PRAGMA quick_check` must pass on resume, else the previous one is used), which already holds every Session ingested before it, and appends the rest; pass the save pass's own options, since it refuses a manifest saved from other Sessions, and a finished pass; `run.json`'s LLM metrics then cover only the resumed part, and the later stores are not byte-comparable with an uninterrupted pass's, since the seeded daemon runs its boot maintenance and the last checkpoint may predate the previous Session's consolidation), `--from-checkpoints DIR` (probes each saved copy in a fresh sandbox, with no import and no LLM call; pass the same `--projects`, `--cap`, `--min-turns` and `--split` as the save pass (it refuses a checkpoint outside the split), so two probing passes that differ only in a setting such as the Injection Gate compare over identical compressed stores and the LLM's run-to-run variance drops out), `--maintenance PASS` (with `--from-checkpoints` only: runs one maintenance pass on each restored store after its vector fill and before it is probed, and reports the store's live bytes, pages in use rather than file size, after the pass; below), `--atypical a,b` (resolved project names, as `resolveProject()` names them, e.g. `agentmemory-sqlite`, left out of the `typical` rollup; default `agentmemory-sqlite,medical-researcher`, which are unlike the repositories the daemon mostly serves; recorded in `summary.json`), `--query-arm ARM` (default `control`; agentmemory only: `control`, `reply-tail`, `reply-head`, `reply-last`, `reply-terms`, `prev-prompt`; shapes the `prompt` sent to the prompt-context probe only, the smart-search baseline keeps the raw prompt; below), `--reply-chars N` (default 1000; cap on the text an arm adds), `--reply-scale K` (default 0 = fixed cap; K > 0 makes the cap `max(0, N − K × prompt length)`), `--terse-only` (an arm shapes only a terse prompt's query, `isTersePrompt()`; a substantive prompt is probed as `control`), `--max-prompts N` (prompts probed per Session, default 40), `--instance N` (default 9, never 0; ports 3111+100N), `--embeddings local|none` (default `local`), `--out DIR` (default `tmp/eval-replay`), `--llm` and `--backend agentmemory|hindsight` (below; checkpoints are agentmemory-only). Subagent transcripts (`agent-*.jsonl`, `subagents/`), sidechain entries and files over 20 MB are skipped. Only turns the Operator typed count as prompts, for the key and for probing: skill bodies (`Base directory for this skill:`, meta turns), continuation summaries, Harness Messages and the "Another Claude session sent a message" relay, slash-command wrappers, `!` shell escapes and their output, and turns that are only `<system-reminder>` are dropped.

`--maintenance` takes one pass, run as one REST call:

| Pass | Call | What it removes |
|---|---|---|
| `evict` | `POST /evict` with the current defaults | what the live daemon's eviction sweep would remove: every Observation with importance below 5 once it is a day old and its Session's stop has finished with it (#225, #230) (the 2026-10-15 maintenance scorecard's `evict` row ran the earlier schedule at `7c0415f`) |
| `auto-forget` | `POST /auto-forget` | what the hourly auto-forget would remove |
| `evict-importance:N` | `POST /evict` | every Observation with importance below N, whatever its age |
| `evict-cap:N` | `POST /evict` | the lowest-importance Observations past N per project |

Every `evict*` pass removes only Observations their Session's stop has finished with (a Summary covering the Observation, and with graph extraction on, the extraction watermark past it; #230), so a store whose Sessions lack Summaries loses far less. The 30-day age override that lifts the rule does not apply to the `evict-*` passes, whose `staleSessionDays` is 36,500. The `evict-*` passes write `mem:config/eviction` into the restored store before the daemon boots, which `mem::evict` merges over its defaults. Both set `staleSessionDays` to 36,500 so the pass never recovers a stale Session, which would need the LLM; plain `evict` keeps the daemon's recovery, which fails without the LLM. The sandbox sets `EVICTION_ENABLED=false`, so its boot sweep never evicts behind a pass. `evict-importance:N` also sets `lowImportanceMaxDays` to 0, and `evict-cap:N` sets `maxObservationsPerProject`. A checkpoint pass reports live bytes whether or not it runs a pass, so compare a maintenance pass with a `--from-checkpoints` pass that runs none. `summary.json` records the pass and the last checkpoint's live bytes before it. Retention eviction, Decay and consolidation are not passes: `mem::retention-evict` and Decay touch only Memories and semantic and procedural memories, no REST route reaches retention eviction, and consolidation needs the LLM, which a probe pass does not have.

Each Session is filed under its repository the way the live hooks' `resolveProject()` files it: the main checkout's basename, shared by every worktree. The runner asks git for the common dir from the Session's cwd (or its nearest surviving ancestor), falls back to the Orca layout `<...>/workspaces/<repo>/<worktree>` for a deleted worktree, and otherwise keeps the importer's name; it passes the result as `project` to the import. So list every directory of a repository (main checkout and worktrees) in `--projects` to replay it whole.

The sandbox runs with `AGENTMEMORY_INJECT_CONTEXT=true`, as the Operator's live daemon does, unless the shell sets it.

Providers are recorded in `summary.json`. Without `--llm` there is no LLM provider, so Memories are synthetic and there are no summaries worth recalling. Sessions then go in through `import-jsonl`, whose Observations rarely name a file (4% on the [2026-10-15 compression replay](../docs/benchmarks/2026-10-15-replay-compression.md), against 76% under `--llm`), so file key items score near zero: compare a no-`--llm` run only with another. To isolate LLM Compression, keep the hook path and turn compression off instead: `--llm` with `AGENTMEMORY_AUTO_COMPRESS=false` in the shell compresses synthetically and still summarizes through the LLM.

`--llm` forwards the OpenAI-compatible provider from the shell (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `OPENAI_REASONING_EFFORT`, `AGENTMEMORY_LLM_MAX_CONCURRENCY`), fixes the daemon's LLM deadline at 10 minutes (`OPENAI_TIMEOUT_MS` and `AGENTMEMORY_LLM_TIMEOUT_MS`, `EVAL_LLM_TIMEOUT_MS` in `runner/sandbox.ts`) whatever the shell says, so a busy shared broker slows a run rather than failing its calls, decodes greedily with a fixed seed (`OPENAI_EXTRA_BODY` = `EVAL_LLM_SAMPLING`, temperature 0, seed 42; the broker's own default is temperature 1, under which two runs of one arm differ), and sets `AGENTMEMORY_AUTO_COMPRESS=true` unless the shell sets it. `import-jsonl` always compresses synthetically, so under `--llm` Session k goes in the way the live hooks send it instead: each prompt and each finished tool call to `/observe` (the hooks' truncation; no assistant text), then the runner waits until every Observation has its compression, awaits `/summarize`, and posts `/session/end`. The consolidation that the end of a Session fans out is not waited for, and the importer's phrase-extracted lessons do not exist on this path. `summary.json` records the model, the base URL's host and the `mem::compress` / `mem::summarize` call counts and mean latency, never a key. Source the provider for that one command, for example `env $(grep -E '^(OPENAI_API_KEY|OPENAI_BASE_URL|OPENAI_MODEL|OPENAI_REASONING_EFFORT|AGENTMEMORY_LLM_[A-Z_]+)=' ~/.agentmemory/.env | xargs) npm run eval:replay -- --llm ...`.

Run every AI-sensitive measurement (`--llm`, `--llm-summary`, `--derived`, `eval:arm`, `eval:fold-drift`, `eval:resume-probe`, reranker and latency runs) under `scripts/with-broker-lock.sh [HOURS] -- <command>`, which takes the lock, runs the command and lifts the lock on exit, failure or interrupt; it exits 3 without running the command when either host already shows a lock. By hand: run `scripts/broker-lock.sh on [HOURS]` before the run and `scripts/broker-lock.sh off` when it ends. The lock rejects traffic to the broker, reranker and embedder (4010, 9202, 9203) from hosts other than this host and the AI machine itself. On this host it also rejects traffic from the current user's `agentmemory.service` cgroup. Other processes here, including eval sandboxes, retain access. A runtime drop-in runs a copy of the script under `$XDG_RUNTIME_DIR/eval-lock/` to update the rule when the daemon restarts and gets a new cgroup. `off` attempts to remove the drop-in, script copy and both rules. The expiry timers remove the rules and leave the restart hook in place until `off` or reboot. The hook needs the local lock table to update the rule. HOURS is a positive integer and defaults to 12. If setup fails, `on` attempts to release both locks and exits 1. `status` prints each host's reject rules or `unlocked`. The script needs passwordless `sudo` here and over `ssh` on the AI machine. It reads the AI machine's address from `OPENAI_BASE_URL` in `~/.agentmemory/.env`.

`--llm-summary` (agentmemory only; excludes `--llm`) is the Summary-only mode: the daemon gets the same provider settings as under `--llm`, but `AGENTMEMORY_AUTO_COMPRESS` is forced `false` whatever the shell says, so Compression stays synthetic and only `mem::summarize` spends LLM calls. It exists because `--llm` sends every Observation through Compression, which on a corpus of Sessions with over 1,000 Observations each outran the shared broker. Observations go to `/observe` as under `--llm`, but the Session is summarized at every Stop instead of once at its end. A Stop is where the live hook fires (`src/hooks/stop.ts`): the main Agent finished a turn and the next prompt, not an interrupt, opens another (`hookSteps()`, `runHookSteps()` in `runner/replay-hooks.ts`; the Hindsight replay counts Stops the same way). Each stop awaits `/summarize`, so it sees only the Observations ingested before it, and `mem::summarize` itself picks a fold into the prior Summary, a full re-read, or "current, reused". No throttle is added: live Stops are held by the daemon until the Session idles, which a replay has no clock for, so every Stop summarizes and a Stop with nothing new costs no LLM call (reused). The live Stop's own `stop` Observation (the reply text) is not posted, as under `--llm`. `summary.json` records `ingestedSessions`, `summarizeCalls`, `failedSummarizeCalls` and `folds` (`folded`, `full`, `reused`, counted from the daemon's log; `full` includes a fold's fallback). A summarize call that finds no Observations is not a failure; any other unsuccessful reply is, and each Session's log line carries `failed=N`. A run with a non-zero `failedSummarizeCalls` did not summarize as live, so its scores are not a measurement.

`--derived` (needs `--llm-summary`; `eval:arm` passes it to the save pass and drops it from the probe) makes each Session's Semantic Facts, and with `GRAPH_EXTRACTION_ENABLED=true` its entity graph, exist before the next checkpoint, so `--from-checkpoints` can measure them (#420, #421). Without it a save pass stores neither: `POST /session/end` fires `mem::graph-extract` and `mem::consolidate-pipeline` fire-and-forget, the runner checkpoints without waiting, and consolidation is held by a wall-clock cooldown that a replay compresses into minutes. After each Session's `session/end` the runner (`runner/replay-derived.ts`), when the shell sets `GRAPH_EXTRACTION_ENABLED=true`, waits for the stop's own graph extraction to land, polling the Session's `graphExtractedThrough` until it reaches the last Observation (it moves only when the whole extraction lands; after 2 hours without movement it gives up), then awaits one `POST /consolidate-pipeline {tier:"all"}`. The sandbox sets `AGENTMEMORY_CONSOLIDATION_COOLDOWN_MS` to a value no clock reaches, so the stop's own consolidation never fires and the runner's call is the only pass; graph extraction is waited for rather than repeated, so no Observation is extracted twice and the daemon's batching, retry and skip rules run as live. The checkpoint for Session N+1 is taken after N's derived work, and a kill mid-derive reruns that Session from its checkpoint. Each Session's log line adds `graph=off|settled|stalled consolidated=true|false`, and `summary.json` records `derivedIncomplete` (Sessions with either a stalled graph or a failed consolidation); a run with it above 0 holds fewer Facts or graph rows than a live daemon would. Daemon behaviour is unchanged for live use. It adds LLM calls for extraction and consolidation per Session, so it costs far more than `--llm-summary` alone.

`--backend hindsight` (default `agentmemory`) replays the same Sessions in the same order into [Hindsight](https://github.com/vectorize-io/hindsight) instead, driven the way its Claude Code integration (`hindsight-integrations/claude-code` 0.7.6, default settings) drives it, and scores the probes the same way (`runner/hindsight.ts`, mapping in `runner/replay-hindsight.ts`). It starts a throwaway `hindsight-eval` container (`ghcr.io/vectorize-io/hindsight:0.10.3`, pinned; docker or podman) on `127.0.0.1:--hindsight-port` (default 18888), with its Postgres under `tmp/eval-sandbox/hindsight/`, and removes both at the end. It always uses the shell's OpenAI-compatible provider, as `--llm` does (`OPENAI_*`; `AGENTMEMORY_LLM_MAX_CONCURRENCY` and `AGENTMEMORY_LLM_TIMEOUT_MS` become Hindsight's concurrency cap and timeout), embeds locally with `BAAI/bge-small-en-v1.5` (the model agentmemory's local embedder runs) and keeps Hindsight's default local reranker. `--embeddings none` is refused. As the integration with `dynamicBankId` does:

- one bank per resolved project, `claude-code::<project>`, with the integration's bank and retain missions;
- each prompt of at least 5 characters is a `prompt-context` probe: a recall of the prompt (first 800 characters) with `budget: mid`, `max_tokens: 1024`, `types: [observation]`, whose size is the `<hindsight_memories>` block recall.py would inject. There is no `session-start` probe, because the integration's SessionStart injects nothing; the `search` probe is a recall of every type, top 5, on the same 800 characters (agentmemory's `smart-search` probe gets the whole prompt). A prompt under 5 characters therefore has a `search` probe and no `prompt-context` probe;
- ingest replays Stop at the end of each answered turn (not after an interrupt): every 10th Stop retains the messages added since the last retain, and SessionEnd retains the rest, as text with tool calls, tool results and thinking left out. That is 0.7.6's default `full-session` mode: the first retain sends its whole window as document `<session>`, and each later one sends only from its last `role: user` message onward (a tool result counts) as `<session>-cN`, so a mid-Session retain usually carries the last turn or less. Hindsight's `main` has since changed this to the whole window and added timestamps; the runner follows the 0.7.6 tag. The runner then waits until the bank has no pending or processing operation (retain and the consolidation that writes observations) before probing the next Session.

Recalled units have no file list, so their files are the paths their text names, relative to any cwd the project ran in. Each probe recalls only its own project's bank, so Right scope reports 0 leaks by construction. `summary.json` records the image id, Hindsight's version, the model and base URL host, retains sent, and LLM calls and mean latency per operation from Hindsight's own request trace, never a key. Expect it to be LLM-bound: on the 2026-10-07 smoke (Hindsight 0.10.2, before the pin; 2 devex Sessions, about 68K retained characters) Hindsight made about 24 LLM calls per retain (fact extraction per chunk, then consolidation in batches of 5 facts), and draining took 31 minutes on a shared broker at concurrency 2.

For a remote embedder set the same variables the daemon reads in the shell, for example `EMBEDDING_PROVIDER=openai OPENAI_EMBEDDING_BASE_URL=... OPENAI_EMBEDDING_API_KEY=... OPENAI_EMBEDDING_MODEL=... OPENAI_EMBEDDING_DIMENSIONS=...`; the sandbox forwards `EMBEDDING_PROVIDER`, `OPENAI_EMBEDDING_*` and `AGENTMEMORY_LOCAL_EMBEDDING_*` (and `RERANK_ENABLED`) when set and `--embeddings` is not `none`. To pick a different on-device model, set it in the shell, for example `AGENTMEMORY_LOCAL_EMBEDDING_MODEL=Xenova/bge-small-en-v1.5 AGENTMEMORY_LOCAL_EMBEDDING_DIMENSIONS=384 npm run eval:suite -- --tier fast` (any model but the default needs its dimensions, or the sandbox daemon fails to start); `eval:suite` records the model (and dimensions) in the run's config, so `--against` names it when two runs differ. Never commit an endpoint.

### Query arms (#310)

Many Operator prompts are one word or a bare skill command, so the prompt-submit query has no terms and the meaning sits in the Agent's previous reply. `--query-arm` appends text to the prompt-context probe's `prompt` (never the smart-search baseline's) to measure what helps before the hook changes. `control` is today's behaviour, byte for byte: it sends the raw prompt with the Agent's last reply as `reply`, as the prompt-submit hook does, and the daemon appends the reply's last 1000 chars to a terse prompt's query (#310, `docs/benchmarks/2026-11-08-terse-prompt-query.md`). Every other arm sends its own composed `prompt` and no `reply`, so it replaces that behaviour rather than adding to it. `reply-tail` and `reply-head` add the last or first N chars of the Agent's last reply (its text blocks after the last tool result, before the typed prompt; tool calls, tool results and thinking excluded). `reply-last` adds the reply's final paragraph, or its final sentence when it ends with a question. `reply-terms` adds the reply's file paths, identifiers (camelCase, PascalCase, snake_case, dotted, `::`) and `#123` refs, deduped, whole terms only. `prev-prompt` adds the Session's previous typed prompt. Each is capped at the `--reply-chars` / `--reply-scale` length. The arm, N and K are recorded in `summary.json` (`run.queryArm`) and printed before the run.

To compare arms, save checkpoints once, then probe the same checkpoints per arm with identical `--projects`, `--cap`, `--min-turns` and `--split`, each into its own `--out`: `npm run eval:replay -- --projects=… --from-checkpoints tmp/eval-replay/checkpoints --query-arm reply-tail --out tmp/eval-replay-tail`. Compare `rightMoment.turnOwn` (below), whose `terse` and `substantive` rows give each arm's hits together with its injected chars (an arm that wins only by injecting more is visible there), on the per-project and `typical` rows (#315). `rightMoment.terse` credits a need any earlier probe delivered, session start included, so it barely moves with the query.

`rightMoment.turnOwn` scores each probed prompt against its own prompt-context Injection only. A turn need is a file an earlier Session of the project read or edited (instruction files excepted) that the prompt's work names: a path in the typed prompt, in any tool call's input (a `Bash` command, a subagent prompt, a `Read`) or in the Agent's text before the next typed prompt (`fileMentions` in `replay-transcript.ts`, `turnNeeds()` in `replay-answer-key.ts`). Each need lists its `sources` (`operator`, `tool`, `agent`), so a comparison can drop needs that only the Agent's text names, which may echo the reply a reply arm queries with. The `turnOwn` rollup counts every source. It is delivered when that prompt's Injection returned an item whose files list or text names it (a whole path, not part of a longer name); most Observations carry no files list. Prompts are `terse` (the `terseTurns` rule: under 3 content words, after a substantive prompt of the Session) or `substantive`; a terse first prompt is in neither. Each row gives `needs` (`{n, hit, share}`), `prompts`, `injectionChars` and `charsPerPrompt`; `scores.ndjson` carries each Session's `turnOwn` so two arms pair per (Session, turn, file). Under `--from-checkpoints` each row also carries `injectionGate` (`{calls, fallbacks}` from that sandbox's `/diagnostics`) when the gate is on: set `AGENTMEMORY_PROMPT_RERANK_URL` in the shell to probe with it, since the sandbox otherwise turns it off.

Output under `tmp/eval-replay/` (gitignored, because it quotes private transcripts): `summary.json` (run config, providers, per-Goal-line numbers), `scores.ndjson` (one row per Session), `worst-cases.md` (up to 20 misses, noise items and leaks, each with Session id and turn). Only the aggregates go into a scorecard under `docs/benchmarks/`.

#### Decision key

`replay-answer-key.ts` finds a revisited decision only by phrase and word overlap, which matched 29 of 1,511 typed turns, so decision delivery needed its own key. `npm run eval:decision-key -- --projects=<dir>,... [--cap N] [--min-turns N] [--rebuild]` (`runner/decision-key-run.ts`; the core is `decision-key.ts`) loads the same Sessions replay would (`replay-load.ts`) and asks the daemon's own LLM provider (the one `eval:fold-drift` uses: `OPENAI_*` from the shell, else `~/.agentmemory/.env`) two questions per Session. First, which decisions the Operator made. Its input is only the typed turns (`replay-transcript.ts` already drops Harness Messages, compaction and continuation summaries, skill bodies and meta turns) and each `AskUserQuestion` call's questions, options and the Operator's answer (`decision-inputs.ts`); Agent prose never reaches it. Second, for each substantive typed prompt up to turn 40, which decisions from earlier Sessions of the same project bear on it (the newest 100 are offered). The result is written once, atomically, to `tmp/eval-replay/decision-key.json`; a rerun reuses it and spends no LLM call unless `--rebuild`. Each Session's extraction and labelling is appended to `decision-key.json.progress.ndjson` as it finishes, so a build killed midway resumes past them on the next run (a Session cut off reruns from its start; `--rebuild` discards the progress), and the progress file is deleted once the key is written. The key is built over every loaded Session whatever the split; the split applies when replay scores.

`eval:replay --decision-key` (agentmemory backend, not with `--keyed-only`) reads that file and, for each expected decision of each probed prompt, asks an LLM judge whether the session-start Injection and the prompt-context Injection of that prompt deliver it (`decision-judge.ts`; a paraphrase counts, an empty Injection never does). Verdicts are cached in `tmp/eval-replay/decision-verdicts.ndjson` by (decision id, sha256 of the injected text), so an unchanged rerun makes no judge call; a torn last line from a kill is dropped when the cache opens. A judge or key-build call that throws (a dropped connection, a timeout) is retried up to 4 attempts with a growing pause (`withRetries()` in `decision-llm.ts`), since a replay cannot resume. The judge and key build decode greedily too. A decision made in a Session not replayed before the probed one is in no store the daemon could hold: it is marked unreachable, never judged, and left out of the shares. Prompt-context injects a Session Summary once per Session, so a decision shown at an earlier turn is missed at every later one: each reachable item also gets `promptSubmitByTurn`, true when its own turn's prompt-context Injection delivers it or, failing that, any earlier prompt-context Injection of its Session since the last compaction before its turn does (`compactedAfter` on `ReplaySession`, from the transcript's compaction summaries). Earlier Injections are judged only for items missed at their own turn, newest first, stopping at the first that delivers, through the same judge and verdict cache. Session start does not feed it. `summary.json` gains `decisionRecall` (`items`, the reachable count, `unreachable`, and `sessionStart`, `promptSubmit` (same turn, unchanged), `promptSubmitByTurn`, `either` as `{n, hit, share}` over reachable items), pooled, under `byProject` and under `typical`. `--decision-key` also adds every Session the key names (the Sessions whose prompts carry expected decisions and the ones those decisions were made in) to the replayed set, even when `--cap` or `--min-turns` would drop it (`selectSessions()` in `replay-load.ts`), in time order with the rest. A save pass whose checkpoints a `--decision-key` probe will read takes `--decision-key` too, so both passes load the same Sessions (the probe refuses a checkpoint outside its split otherwise); the transcript must still sit under a `--projects` directory, so a corpus built before the key needs those transcripts added (`tmp/replay-corpus-v2` is the frozen corpus plus the 8 origin Sessions the first key named outside it). When the key still names a Session outside the replayed set, replay warns on stderr with the count of items and the Session ids, and `eval:decision-key` warns the same for its projects against an existing key; `decisionRecall.unreachable` is then above 0. Replay writes the replayed Session ids to `<out>/sessions.json`. Both files quote the Operator and stay under `tmp/`; only aggregates are published.

`--attribute` (with `--from-checkpoints` and `--decision-key`; no LLM beyond the judge's cached verdicts) labels each reachable key item with where it was lost, from the origin Session's Summary `keyDecisions` in the restored store that item was probed against (`decision-attribution.ts`): `no-summary` (no Summary), `not-in-summary` (the judge finds the decision in none of its decisions), `beyond-render-cap` (in the Summary but not in the first `MAX_DECISIONS` (10) that `src/functions/prompt-context.ts` renders), `in-render-cap` (in the rendered decisions, each cut to 600 chars by `cutDecision()` as Injection cuts it). `decisionRecall.attribution` gives `{n, delivered}` per label, pooled, under `byProject` and under `typical`; each row in `scores.ndjson` carries its `where`.

#### Broker profile for summarize runs

Run every summarize-bearing eval (`eval:fold-drift`, `eval:replay --llm-summary`, `eval:arm`) on the broker's `general-eval-b` profile (`OPENAI_MODEL=general-eval-b`): one slot, caches off, so no other request shares a batch. A greedy call still does not always repeat byte for byte: two runs on one instance matched 4 to 8 of 8 replies, and a freshly started instance 0 of 8 (`docs/benchmarks/2026-11-07-eval-prompt-cache.md`). Measured on 8 real summarize chunks (`docs/benchmarks/2026-11-07-eval-broker-throughput.md`), `--parallel` 2 and 4 gave no more output tokens per second than 1 and repeated 0 of 8 replies exactly, so `general-eval-b` stays at `--parallel` 1 and there is no faster eval profile. Naming the CPU route (`cpu/<model>/general-eval-b`) beside the GPU one was measured too (`docs/benchmarks/2026-11-12-eval-broker-cpu-route.md`) and not adopted: it did not reliably shorten the wall, and the two backends give different replies to every chunk, so never split one replay across backends. Prompt caching (`--cache-ram 8192 --ctx-checkpoints 8`, with or without `--mmproj`) was measured too (`docs/benchmarks/2026-11-07-eval-prompt-cache.md`) and not adopted: distinct summarize prompts share only the 542-token system prompt, so wall time did not fall, and every changed setting changed the reply bytes. `general-eval-b` keeps `--cache-ram 0 --ctx-checkpoints 0 --cache-reuse 0` and the projector. Its replies repeat exactly only within a quiet stretch of one instance, not across an instance restart, so rerun a baseline right before comparing.

- `SUMMARIZE_CHUNK_CONCURRENCY=1`, the slot count; a higher value only queues chunks behind the slot and multiplies each call's latency (a 14k-token chunk took 27 to 51 s alone, 66 s mean with two in flight).
- For `eval:fold-drift`, `AGENTMEMORY_LLM_TIMEOUT_MS=300000`: about six times the slowest call measured at that concurrency. The shell's value is the live daemon's, so set both for the eval command only; never edit `~/.agentmemory/.env`. `eval:replay` and `eval:arm` ignore it and keep their fixed 10-minute deadline (`EVAL_LLM_TIMEOUT_MS`, above).
- A baseline or stored output made on another profile setting (`general`, a different `--parallel`, caches on, another model file) is not comparable with one made on `general-eval-b` at `--parallel` 1; rerun the baseline on the same setting. Even on the same setting, a stored output from an earlier instance carries that reply noise, so for an A/B run the baseline arm in the same window as the others rather than re-scoring a stored one with `--rescore`.

#### Decision-key A/B arms

`npm run eval:arm -- --ref <git ref> --label <name> [replay flags]` (`runner/arm.ts`) builds one arm end to end. It adds a locked worktree on a new branch `eval-arm/<name>` at the ref under `tmp/eval-arms/<name>/tree`, runs `npm ci` and `npm run build` there, copies `tmp/eval-replay/decision-key.json` and the verdict cache in when they exist, then runs the save pass (`--save-checkpoints --decision-key`) and the probe (`--from-checkpoints --decision-key`) with that ref's own runner. Pass the replay flags both passes share (`--projects`, `--root` as an absolute path, `--cap`, `--min-turns`, `--instance`, usually `--llm-summary`); `--llm` and `--llm-summary` go to the save pass only, and `--out`, `--save-checkpoints`, `--from-checkpoints` and `--resume` are refused because the arm sets them. The shell supplies the provider, as for `--llm-summary`. A save pass that logs `failed=N` above 0 for a Session is killed, its checkpoints taken after that Session are deleted, and it resumes from the last clean one (`resumePlan()` in `arm-core.ts`), up to 40 attempts; a failed probe is retried up to 6 times (verdicts are cached). It costs hours of LLM time. Output: `tmp/eval-arms/<name>/out/{save,probe}` plus `save.log` and `probe.log`. Its manifest rewrites are atomic. Rerunning the same `--ref` and `--label` continues the arm in its existing tree with the key and verdict cache it already holds: a save pass whose `run.json` records no failed summarize is kept, an unfinished one resumes from its manifest, and the probe runs again. An arm whose setup never finished (no `tmp/eval-arms/<name>/ready`) is refused; remove it and start over. The worktree stays locked so the probe can be rerun; once the arm is compared, remove it with `git worktree unlock`, `git worktree remove` and `git branch -D eval-arm/<name>`.

To compare session-start Injection alone from one existing save pass, run both arms with `--archive <completed-checkpoint-dir> --startup-only --cached-decisions --key <absolute-frozen-key>`. Pass the archive’s transcript selection and use a different arm label and sandbox instance for each build. The sandbox runs BM25 with the archive clock and never calls a provider. The decision cache must already contain every needed verdict in `<absolute-frozen-key>.verdicts.ndjson`, using the standard decision judge cache format. A missing judgment fails the probe. Use `--capture-startup` in place of `--cached-decisions --key ...` to capture the two builds’ privately rendered context for preparing that cache. A capture is written to `out/startup-capture` and may reuse the build when scoring later. SQLite, transcript, key and cache bytes are hashed before and after scoring. A resume requires identical inputs. `eval:compare` checks the saved input digests and reachable decision items charged to both arms.

`npm run eval:compare -- <A> <B>` (`runner/compare.ts`) takes two probe output directories or two arm labels (resolved to `tmp/eval-arms/<label>/out/probe`). It pairs decision items from the two `scores.ndjson` files by (Session, turn, decision) over items reachable in both (a row without `reachable` counts as reachable), counts an item delivered when session start or prompt submit delivered it, prints both, A-only, B-only and neither, and the exact two-sided McNemar p (`mcnemarExact()` in `compare-core.ts`), and a second line pairing the same items with prompt submit credited by turn (`promptSubmitByTurn`; no McNemar, and a run probed before the flag existed is named instead), then every other numeric `summary.json` metric side by side (per-project, `typical` and per-kind branches left out). It exits 1 without comparing when either run's save pass shows `failedSummarizeCalls` above 0 (read from the `run.json` beside the checkpoints the probe's `summary.json` names, else, for an arm whose worktree is gone, `out/save/checkpoints/run.json`; a probe whose save-pass `run.json` cannot be read is refused). Both runs must come from one frozen corpus (same selection fingerprint).

#### Freezing the corpus

Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30) from `~/.claude/projects`, so a later replay can select a different Session set and its numbers are not comparable. To compare runs, copy the projects directories once into a folder under `tmp/` (private, never committed), for example `mkdir -p tmp/replay-corpus && cp -rL ~/.claude/projects/<dir> tmp/replay-corpus/` (or `rsync -aL`), and pass `--root tmp/replay-corpus` to every run. Each run records `selection: { sessions, fingerprint }` in `summary.json` (and the checkpoint `run.json`); the fingerprint hashes the sorted ids of the scored Sessions. Two runs compare only when their fingerprints match: `eval:suite --against` prints a warning when they differ or one run predates the field, and still compares.

#### Answer key

Derived from Session k's transcript against earlier Sessions of the same project (Recall is project-scoped, so another project's Session could never have been injected):

| Rule | Key item | Delivered when |
|---|---|---|
| Files needed | a file Session k read or edited (project-relative path) that an earlier Session also read or edited, at its first turn of use; never `CLAUDE.md`, `AGENTS.md`, `GLOSSARY.md` or `LESSONS.md`, which the Agent reads by convention; older transcripts also exclude `CONTEXT.md` (the former glossary name) | a probe at turn <= that turn returned an item whose files list names it |
| Repeated correction | a human turn of k that looks like a correction (`no`, `don't`, `I told you`, `stop doing`, ...; at most 500 chars) and shares >= 3 content words and at least half the shorter side with an earlier correction | an Injection at turn < k's turn returned an item holding >= 60% of the earlier correction's content words |
| Decision revisited | a non-correction turn of k that shares the same overlap with an earlier turn phrased as a decision (`decided`, `go with`, `from now on`, `we'll use`, ...) | an Injection at turn <= k's turn returned an item holding >= 60% of that earlier turn's words |

Session start is turn 0; a prompt's Injection arrives before the work on that prompt. A file need first used after a terse reply (fewer than 3 content words, such as "go ahead" or "2") that follows a substantive prompt of the same Session is keyed with `terse: true` and reported as `rightMoment.terse`, outside the headline and the worst cases: its need came from the earlier prompt, whose probes already count because they precede the deadline. A repeated correction means the Agent went wrong on the prompt before it, so the Injection at the correction's own turn is too late. The same key is also checked against the `smart-search` probes, for the "search alone" baseline (the same deadline).

#### Scoring per Goal line

| Goal line | Metric |
|---|---|
| Right content | share of Injected items Session k used (item files overlap files k touched, or the item delivers a key item, or it bears on a human turn of k); Injection chars per used item |
| Right moment | share of key items delivered in time by Injection alone, by search alone, and by either; split by rule |
| Right scope | Injected items whose project is not Session k's project (target 0) |
| Durable beats recent | share of repeated corrections whose earlier correction was injected before the repeat |
| Least record | store bytes at the end (database + WAL; live bytes, pages in use, in a checkpoint pass) per distinct item ever used |
| Never on the critical path | p50/p99 of each probe, and how many exceeded the 2.5 s hook timeout |
| Operator attention | store growth in bytes per replayed week (span of start times, at least one day; live bytes in a checkpoint pass) |

`summary.json` and the printed output also carry `byProject` (every metric above, per resolved project; store size and growth are run-wide, so only the pooled row carries `leastRecord` and `operatorAttention`) and `typical` (`{excluded, summary}`: the same metrics over the Sessions of projects not in `--atypical`). The pooled numbers are unchanged. Reading rule: a change ships on the pooled number only when it does not lose on the `typical` row.

#### Blind spots

The key is a proxy and the numbers are not accuracy:

- A file the Agent read again is not proof the Agent needed the Memory about it; a Memory that was used without touching a file is invisible. The audit in each scorecard measures how many proxy misses were real.
- Correction and decision detection is by phrase and word overlap. It misses paraphrases and corrections the Operator typed in an unusual way, and flags quotations or pasted text that happen to match.
- Items count as "used" by the same word-overlap test, so a Memory that shaped the Agent's behaviour without sharing words with any prompt counts as noise.
- The hooks' `-<6 hex>` suffix for a second repository with the same basename (`~/.agentmemory/project-names.json`) is not reproduced: two such repositories replay as one project.
- Sessions are ordered by start time and ingested whole, so a Session that overlapped a later-starting one (parallel worktrees) is in the store before the later one is probed, including turns that happened after that probe's moment.
- Under `--llm`, consolidation runs on the daemon's wall-clock cooldown, which a replay compresses, so how many consolidation passes a probe has seen differs from the live daemon.
- Without an LLM provider the sandbox holds no Memories beyond lessons the importer extracts by phrase, so the "titles and concepts of earlier Memories" form of a revisited decision is not measured; decisions come from earlier human turns.
- Which repositories to replay is the caller's pick; the runner does not choose the busiest N.
- Only prompts up to `--max-prompts` are probed (default 40, so the tail of a long Session is never scored), and only Sessions with `--min-turns` human turns are replayed. History before the oldest transcript on disk is absent.
- Every probe is compared against the 2.5 s Injection timeout of the context-injecting hooks (`INJECT_TIMEOUT_MS`), including `smart-search`, which has no hook.
- "Least record" divides the final store size (database plus WAL) by distinct used items; the WAL is not checkpointed first, and the store includes Sessions replayed after the last use.
- Files outside the Session's cwd (`~/.claude`, `/tmp`) are ignored on both sides.
- Under `--backend hindsight`, retains carry no timestamp (the integration sends none), so every unit is dated at replay time, not at the Session's time. Latency is the HTTP round trip to the container, compared against agentmemory's 2.5 s budget; the integration's own recall timeout is 10 s.

### External text (#396)

Measures whether commit, PR and issue text adds Recall value. `npm run eval:external-corpus -- --out tmp/<dir>/corpus.json <repo checkout>...` reads each checkout's `git log` (with changed paths) and `gh pr|issue list`, dating a commit by its committer date and a PR or issue by `closedAt ?? updatedAt`. `eval:replay --from-checkpoints <dir> --external-corpus <corpus.json> --external-arm <arm>` then ingests, into each restored checkpoint, the arm's items dated before that Session's start (`prompt_submit` Observations, one Session per project and source, a commit's changed paths as `files`) and probes as usual. The arms are `none`, `commits`, `prs`, `issues`, their pairs joined by `+`, and `commits+prs+issues`; one save pass serves them all. `summary.json` gains `external` (injected and used items and chars per source), and `--resume` with `--from-checkpoints` continues a killed probe pass past the Sessions already in its `scores.ndjson`. `npm run eval:external-compare -- <dir>` (arms in `<dir>/arm-<arm>/`) prints the pooled and typical tables and each arm's paired McNemar against `none`. The store bytes it reports are read before the items are ingested. Result: [2026-11-13 external text](../docs/benchmarks/2026-11-13-external-text.md).

### Lesson project identity (#597)

`npm run eval:lesson-identity -- --store <copy of the store> [--names <project-names.json>]` uses surviving Session checkouts to infer where Lessons filed under a bare project name belong. The checkouts must share an origin that hashes to the suffixed sibling (`<name>-<6 hex>`), and another origin must have claimed the bare name. The runner moves the Lessons in memory and compares `mem::lesson-recall` before and after using each Lesson's context or, if blank, its content. It counts moved hits in same-name controls and checks whether each queried Lesson appears in other projects after the move. Copy the live store first with `VACUUM INTO` over a read-only connection. The runner opens the copy read-only and reports a fresh `tmp/lesson-identity-*/result.json` path when it finds a move.

### Resume probe (#587)

`npm run eval:resume-probe -- (--projects=<dir>,... | --mention TEXT [--newest N]) [--limit 60 | --pilot] [--reader MODEL] [--judge MODEL] [--arms <module>] [--tail-tokens N] [--label NAME]` (`runner/resume-probe.ts`) measures whether an Agent resumed with a given resume Injection still knows its next action and open work. It also guards a treatment that changes that Injection, such as #610's skipping of restated session-start lines.

- **Cohort.** Every `SessionStart:resume` hook in the Operator's main transcripts under `--root` (default `~/.claude/projects`), selected by the dev split (`split.ts`, bench `resume-probe`; the holdout stays sealed). Transcripts are streamed line by line at any size (resumed Sessions are the long ones), and a transcript with several resumes yields one cohort item per resume (`resumeCandidates`). A resume with no Operator turn and no Agent action after it is excluded and counted. `--mention TEXT --newest N` replaces `--projects` with every project under `--root`: the N newest main transcripts that contain TEXT (the #610 corpus is `--mention agentmemory- --newest 2500`; its counts grow with the Operator's store, and the run's are in [2026-11-30 resume restated lines](../docs/benchmarks/2026-11-30-resume-restated-lines.md)). The first `--limit` (60) by a fixed hash of the resume id make up the cohort.
- **Reader input.** The conversation since the Session's last `compact_boundary`, as Claude Code resends it (Operator turns, Agent text and tool calls, tool results cut to 1,000 chars, a compaction summary), tail-capped at `--tail-tokens` (100,000, the same text in every arm), then the arm's resume Injection, then the question: next action and open work.
- **Arms.** The control is the Injection as recorded. A treatment is an `Arm` (`{ name, apply({ resumeInjection, priorInjections }) => text }`, its name distinct and not `control`), where `priorInjections` are the SessionStart and prompt hook outputs since the last compaction. `--arms <module>` default-exports an `Arm[]`; without it only the control runs.
- **Answer key.** Taken from the transcript after the resume, up to the next compaction or session start: the Operator's first 3 typed turns and the Agent's first 8 actions. It reads nothing the arms were given.
- **Scorer.** One blind judge call per resume (`--judge`, default `claude-sonnet-5-5`): the arms' answers are labelled Answer 1, 2, ... in an order fixed per resume by a hash of the resume id, and no arm name reaches the prompt. Per answer: correct next action, invented progress, missed open work. A reply that is not that JSON for every answer is asked again, up to 3 judge calls, all counted in judge usage.
- **Decision rule** (`decideTreatment`): net loss (control-only correct minus treatment-only correct) of at most 2 passes, 3 is inconclusive, 4 or more rejects; any rise in invented progress rejects.
- **Model calls.** The reader and the judge each run `claude -p --model <m> --output-format json --no-session-persistence --setting-sources "" --strict-mcp-config --tools "" --disable-slash-commands --system-prompt-file <file>` with the prompt on stdin, through the CLI's own login (no API key). A call past 10 minutes is killed with every process it started, as is a call in flight when the runner is stopped by SIGINT, SIGTERM or SIGHUP; a failure reports the end of the CLI's stderr, and a failed call is retried up to 3 attempts. No settings, plugins, MCP servers, tools or skills load, so no agentmemory hook fires and nothing reaches the live store. Tokens (fresh, cache-written and cache-read input, and output) and `total_cost_usd` come from the JSON result (`parseCliResult`); `summary.json` reports reader and judge usage separately.
- **Pilot.** `--pilot` runs 5 resumes with the control only; run it once per `--reader` (the judge stays `--judge`) and compare tokens, cost and wall time in `summary.json` before choosing the reader for the full run.
- **Kill safety.** Each finished resume is appended to `tmp/eval-resume-probe/<label>/rows.ndjson` once judged; a resume cut off midway reruns from its start; the first run freezes its selection options and its cohort's resumes (id, transcript, project) in `cohort.json`. A rerun with the same `--label` and arms re-reads each frozen resume from its transcript, so a store that grew since still resumes the same cohort; it scores, tallies and decides that cohort alone, skipping finished resumes, and refuses other selection options or a transcript that no longer holds a frozen resume. `summary.json` holds the aggregates. Rows quote private transcripts; only aggregates reach `docs/`.
- **#610 arm and char side.** `runner/resume-restated.ts` default-exports the `skip-restated` arm (`--arms eval/runner/resume-restated.ts`): the resume Injection reduced to its lines absent from every Injection since the last compaction, empty when none. Boilerplate is the fixed lines `src/functions/context.ts` emits (fence, preface, block headings with their instruction lines, the pinned-slot truncation marker) and blank lines; session and summary headings count as content. Lines match after trimming. `npm run eval:resume-restated -- --mention TEXT [--newest N]` (`runner/resume-restated-measure.ts`, no model calls) reports, over all resumes found, the dev-split usable resumes and the probe cohort, the share of non-boilerplate and of all chars removed and the arm's compute per resume, into `tmp/eval-resume-probe/<label>/restated.json`. The reader sees only the arm's text, not the earlier Injections the resumed context still holds, so the probe is pessimistic for a treatment that drops restated lines.

Tested in `test/eval-resume-probe.test.ts` and `test/eval-resume-restated.test.ts`.

### Corrections as rules (#600)

`npm run eval:correction-key -- --projects=<dir>,... [--root DIR] [--cap N] [--min-turns N]` (`runner/correction-key-run.ts`) builds a frozen key of Operator corrections from typed turns only (`runner/correction-key.ts`: the decision-key prompts with the Agent's preceding reply as context, then a pairwise check for a later same-project correction that supersedes an earlier one) into `tmp/eval-corrections/correction-key.json`; it is private.

- `eval:replay --key <file>` scores against that key instead of the default decision key.
- `eval:replay --from-checkpoints <dir> --rules-arm none|corrections|approved` writes, before each Session, a `type: "rule"` Memory for every `isCorrection` typed turn from earlier Sessions of the same project (`corrections`); each score then carries `rules: { written, pinned, blockChars }`.
- `eval:replay --rules-arm approved --approved-rules <file>` pins only the detected corrections whose `<sessionId>:<turn>` is in that JSON array (#646). `npm run eval:rule-approval -- --projects=<dir>,... [--key FILE]` (`runner/rule-approval.ts`) writes the array, loading the same Sessions as the probe (those the key names are kept past `--cap`): a blind LLM reviewer, in batches of 8, accepts or rejects each candidate as a stand-in for the Operator, and `approved-rules.json.verdicts.ndjson` keeps every verdict (it accumulates across runs and serves as a cache), and `approved-rules.json.reviewed.json` lists the candidate ids of the latest run. The replay reads the latter as the reviewed set and exits non-zero, before any sandbox starts and naming the ids, when a detected rule in an ingested Session was never reviewed (#654): run both with the same `--projects`, `--cap`, `--min-turns` and `--key`. Its review-time figure is an estimate from words read and a fixed decision time, not a timed review.
- `npx tsx eval/runner/correction-report.ts --projects=<dir>,... --key FILE --treatment <probe dir>` audits the pinned rules: how many the key supports, how many are unsupported or stale, detected rules per Operator-week and the largest Rules-block share of the budget (`ruleAudit`).
- Compare arms with `npm run eval:compare`. Scorecard: `docs/benchmarks/2026-11-30-corrections-as-rules.md`.

Tested in `test/eval-correction-key.test.ts` and `test/eval-rule-approval.test.ts`.

### Exact-decision control (#596)

`npx tsx eval/runner/exact-decision-control.ts --from <save checkpoints> --baseline <probe scores.ndjson> --out <dir> --mode front|append --projects a,b --root DIR` copies a save pass's checkpoints and writes each missed key decision (`not-in-summary` or `beyond-render-cap` in a `--attribute` probe) into its origin Session's Summary, only when the source input appears in that Session's Observations. `front` is the upper bound, `append` puts it after the Summary's own decisions. Probe the copy with the baseline's flags and `eval:compare` it against the baseline; nothing else changes. Scorecard: `docs/benchmarks/2026-11-30-exact-decision-control.md`.

## Kill safety

Every runner survives being killed at any instant, a power cut included, and a rerun starts from what it left. State lives under the repo's `tmp/` or `eval/reports/`, never `/tmp`. The shared helpers are in `runner/durable.ts`: whole-file state (`manifest.json`, `run.json`, `summary.json`, the decision key, `meta.json`) is written to a `.partial` file, fsynced, renamed into place, and the directory fsynced; an ndjson row (`scores.ndjson`, the verdict cache, fold-drift's checkpoint file) is appended and fsynced when its unit finishes; an ndjson reader drops a torn last line (a torn line anywhere else is an error) and `--resume` cuts it off before appending. A unit cut off midway reruns from its start. Tested in `test/eval-durable.test.ts`.

`--resume` skips the units `scores.ndjson` already holds, for `eval:longmemeval` (a question per adapter), `eval:dolphinbench` (a question per adapter and path), `eval:beam` (a question per adapter; a question with fewer than all its `k` rows is dropped and rerun), `eval:replay --from-checkpoints` and `--save-checkpoints`, `eval:fold-drift`, and `eval:resume-probe` (a resume per row; it always resumes). It needs the same options as the interrupted run. `eval:suite --resume` (same `--label`, tier and holdout flag) keeps every bench whose `<bench>.done.json` records exit code 0, passes `--resume` to LongMemEval, and reruns the others from the start. `eval:coding-life`, `eval:pmb`, `eval:supersession` and `eval:burst` finish in seconds to a few minutes and spend it on ingest or seeding that a resume would repeat, so they rerun whole, but their output files are written atomically; `eval:burst` builds its seed store as `seed-N.sqlite.partial` and renames it, so a killed build is never trusted. `eval:gate` always starts fresh.

## Repo layout

```text
eval/
├── README.md
├── baselines/
│   ├── coding-agent-life-v2.json  CI gate: per adapter × path floors, tolerance and p95 latency ceilings
│   └── pinned-rules.json          CI gate for data/pinned-rules (eval:gate:rules)
├── runner/
│   ├── types.ts                   Adapter, Question, QueryResult, ScoreRow
│   ├── score.ts                   per-question scoring, per adapter × path aggregation, baseline gate
│   ├── sandbox.ts                 throwaway daemon under tmp/eval-sandbox/
│   ├── load.ts                    LongMemEval JSON → Question[]
│   ├── beam-load.ts               BEAM rows → Question[] (Turns as Sessions, source_chat_ids as gold)
│   ├── adapters/
│   │   ├── agentmemory.ts         capture path in; smart-search, session/start, prompt-context, context out
│   │   ├── grep.ts                tokenized substring baseline
│   │   ├── random.ts              seeded random control
│   │   └── vector.ts              OpenAI embeddings + cosine
│   ├── dolphinbench.ts            DolphinBench retrieval runner (eval:dolphinbench)
│   ├── dolphinbench-load.ts       DolphinBench parquet → Question[] (gold = establishing messages)
│   ├── longmemeval.ts             public benchmark runner (--concurrency N: one sandbox per worker)
│   ├── beam.ts                    BEAM retrieval-only runner (one sandbox per conversation)
│   ├── pmb.ts                     PrecisionMemBench runner
│   ├── pmb-score.ts               PrecisionMemBench case scoring, ported from upstream
│   ├── burst.ts                   eval:burst CLI: N Sessions opening together over a seeded store, first-Injection latency
│   ├── burst-core.ts              its latency, in-time count and per-run summary
│   ├── burst-workload.ts          the synthetic Session workload eval:burst and eval:late-completions share
│   ├── late-completions.ts        eval:late-completions CLI: hook calls paired to daemon Injection Records by request id
│   ├── late-completions-core.ts   its pairing, tally and live-join helpers
│   ├── late-completions-live.ts   eval:late-completions-live: live-store copy joined to missed-injections.jsonl
│   ├── supersession.ts            supersession runner: stale-first rate per record kind and surface
│   ├── supersession-cases.ts      its fixtures: eight lexical pairs per docs/supersession.md cell
│   ├── supersession-score.ts      its per-case classification and per-cell rates
│   ├── split.ts                   dev/holdout split, the holdout seal and ledger
│   ├── suite.ts                   eval:suite: tiers, parallel benches, comparison
│   ├── suite-stats.ts             pooled ratios and the paired bootstrap
│   ├── coding-life.ts             in-house benchmark runner
│   ├── replay.ts                  replay runner over ~/.claude/projects transcripts (daemon glue)
│   ├── fold-drift.ts              eval:fold-drift CLI: store → providers → table and JSON
│   ├── fold-drift-stop.ts         early-stop decision against a baseline's per-Session counts
│   ├── durable.ts                 atomic and fsynced writes, durable ndjson append, torn-tail-tolerant reader
│   ├── fold-drift-resume.ts       per-Session NDJSON checkpoint and --resume for eval:fold-drift
│   ├── fold-drift-core.ts         full pass vs fold sequence over mem::summarize, decision matching
│   ├── replay-transcript.ts       transcript JSONL → Session (prompts, files, turns, preceding reply)
│   ├── replay-query-arm.ts        --query-arm: prompt + reply/prev-prompt text per arm
│   ├── replay-answer-key.ts       files needed, repeated corrections, decisions revisited
│   ├── replay-load.ts             --projects directories → ordered, project-resolved Sessions (replay and the decision key)
│   ├── decision-key-run.ts        eval:decision-key CLI
│   ├── decision-key.ts            LLM-built frozen decision key: extract decisions, label later prompts
│   ├── decision-inputs.ts         typed turns + AskUserQuestion Q&A, the only extractor input
│   ├── decision-judge.ts          LLM delivery judge, on-disk verdict cache, per-Session outcomes
│   ├── decision-attribution.ts    --attribute: origin Session's Summary (read-only from the checkpoint) → miss label
│   ├── decision-llm.ts            the daemon's provider as a completion function; key and cache paths
│   ├── arm.ts                     eval:arm CLI: ref → locked worktree → save pass with resume → probe
│   ├── arm-core.ts                eval:arm arg parsing, failed-Session detection, resume plan
│   ├── compare.ts                 eval:compare CLI: two probe runs → paired decision items, McNemar, metrics
│   ├── compare-core.ts            decision pairing, exact McNemar, failedSummarizeCalls refusal
│   ├── replay-checkpoints.ts      save-pass manifest, --resume checks, checkpoint write
│   ├── replay-selection.ts        scored-Session fingerprint and the cross-corpus comparison warning
│   ├── replay-pairing.ts          probes → their Injection Records, per source, skipping below-floor turns
│   ├── replay-hooks.ts            transcript → the /observe payloads the hooks would have sent and Stop boundaries (--llm, --llm-summary)
│   ├── replay-derived.ts          --derived: wait for the stop graph extraction, then one consolidation pass, per Session
│   ├── graph-wait.ts              GRAPH_EXTRACTION_ENABLED=true adapters: wait for Summaries and graph extraction, then rebuild the snapshot
│   ├── replay-hindsight.ts        transcript → Hindsight retains; recall results → probe items
│   ├── hindsight.ts               throwaway Hindsight container and its HTTP calls (--backend hindsight)
│   └── replay-score.ts            per-Goal-line scoring, summary, worst cases
├── holdout-ledger.ndjson          one line per holdout look (every `--split holdout` or `all`)
└── data/
    ├── precisionmembench/         upstream fixtures @ b95d6ab, MIT
    ├── pinned-rules/              17 Sessions (3 of them rules) and 6 session-start / pre-compact questions
    └── coding-agent-life-v2/
        ├── sessions.json          22 Sessions as tool-call Observations, each with a fixed 1-10 importance
        └── queries.json           38 questions with path, project and gold Session ids
```

Reports land in `eval/reports/<bench>/` (gitignored): `scores.ndjson` (one row per question, with the Session ids returned) and `summary.json`.

Published scorecards land in `docs/benchmarks/YYYY-MM-DD-<bench>.md`; the current one is [2026-10-06-coding-agent-life-v2](../docs/benchmarks/2026-10-06-coding-agent-life-v2.md).

## Writing a new adapter

1. Implement `Adapter<State>` from `eval/runner/types.ts`:
   ```ts
   import type { Adapter } from "../types.js";
   export const myAdapter: Adapter<MyState> = {
     name: "my-adapter",
     paths: ["search"],
     async init(sessions, config) { /* index */ return state; },
     async query(q, state, k) { /* search q.question */ return { ranked }; },
   };
   ```
2. Register it in the `ADAPTERS` map of `eval/runner/{longmemeval,coding-life}.ts`.
3. Run it against `coding-agent-life-v2` before spending anything on LongMemEval.

## Writing a new question

Add it to `data/coding-agent-life-v2/queries.json` with a `path`, a `project`, and the gold Session ids — `[]` when the right Injection is nothing. Every captured Observation carries an `importance` (1-10: decisions and fixes high, routine reads low). Session-start keeps a Session's top 5 Observations by importance, so a rating only changes the Injection for a Session with more than 5 Observations. `ledg-006` is that Session: its gold content is four high-importance Observations, and its prompt and four low-importance ones carry `"routine": true`, which keeps them out of attribution, so inverting the sort in `src/functions/context.ts` drops the Session from the Injection and `eval:gate` fails. Do not mark gold content routine, and give a Session's Edits different files (the same tool input is deduplicated). Every Observation's first 48 output characters must be unique across Sessions, because that is how an Injection is attributed; `test/eval-adapters.test.ts` checks it.

## Receipts

`AGENTMEMORY_RECEIPTS=true` on the live daemon and hooks records, at each session start, prompt and pre-compact, what #604, #594 and #578 need and the archive lacks: a git ref pinning the exact checkout (`refs/agentmemory/receipts/<session>/<ms>`), the transcript's path and byte size, per-scope counts and write generations, exact blobs of the project's and Global Memories and Lessons, and (at prompt submit) the gate trace. One NDJSON line per Session under `<data-dir>/receipts/`, blobs under `receipts/blobs/`, 256 MiB cap. Facts, Summaries and Insights are counted but not snapshotted, so a replay from receipts restores Memories and Lessons exactly and the rest only to the count. See `CLAUDE.md`, Receipts.
