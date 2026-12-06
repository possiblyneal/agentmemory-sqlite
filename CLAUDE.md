# agentmemory — Agent Instructions

## Goal

Put the right Memory in front of an Agent at the moment it needs it, and pay as little as
possible to be able to do that. Every feature here is judged against that sentence.

- **Right content** — Recall returns what bears on the work in hand, not everything that
  matched the query. A near-miss that costs the Agent a read is worse than one fewer result.
- **Right moment** — context arrives at hook boundaries (session start, user prompt,
  pre-compact) without the Agent having to know to ask. Memory the Agent must remember to
  query is memory that goes unused.
- **Right scope** — results are bounded by project and Session
  (`scope: "project" | "global"`, `src/types.ts:309`). Branch is not a bound: every branch
  and worktree of a repo shares one project (`test/branch-recall.test.ts`). One repo's work
  never surfaces in another's. Project-scoped Recall excludes a non-Global Memory with no
  resolvable project, checking its own project before its Session and Summary; unscoped Recall
  still returns it. An Observation with no resolvable project still passes the project filter.
- **Least record that restates** — store the smallest durable claim that reconstructs a
  decision later: the conclusion and why, not the transcript that produced it. Observations
  are raw and cheap; a Memory earns its place by being worth re-reading.
- **Durable beats recent** — a correction that changes future behaviour outranks a log of
  what happened. Volume is a cost, not a measure of success; Eviction is expected, not a
  failure mode.
- **Never on the critical path** — memory accelerates a Session and is never a dependency of
  one. A dead daemon, a missed hook, or a slow Recall degrades the work; it does not block
  it.
- **The Operator's attention is the scarce resource** — disk growth, restarts, and noisy
  recall are the real costs, and they land on one person.

## Evidence

Changes to Recall, Injection, Summaries and storage are made on measured evidence. Form a
hypothesis from the Operator's Session history (replay misses, the decision key, Missed
Injections, the live store read-only), from another memory system's code
(`docs/research/memory-repos.md`), or from a paper (`docs/research/memory-papers-survey.md`);
test it with an eval in `eval/README.md`; ship it only on a measured gain.

- `docs/experiments.md` is the ledger of every hypothesis tested, kept, rejected, inconclusive
  or a finding. Read it before choosing a lever; add a row when an experiment ends, with a
  Retry if condition for anything not kept; never delete a rejected row. `test/consistency.test.ts` fails when a scorecard has no row or a rejected or inconclusive row has no Retry if.
- The numbers go in a dated scorecard under `docs/benchmarks/`, which the row links.
- A change the measurements need (a runner, a metric, a corpus fix) is a ticket on this fork.

## Architecture

agentmemory is a persistent memory system for AI coding agents. It runs as a single process on one in-process Engine ([ADR 0001](./docs/adrs/0001-single-in-process-sqlite-engine.md)) — importing `src/index.ts` *is* starting the daemon. There is no separate runtime to install, spawn, adopt or stop.

The Engine keeps the three primitives (Worker/Function/Trigger) as its internal dispatch model: work is registered by id with `sdk.registerFunction`/`sdk.registerTrigger` and invoked with `sdk.trigger()`. Route everything through those — never reach past the Engine to open your own SQLite handle.

- **Engine**: `createInprocSdk()` in `src/engine/inproc/sdk.ts`, over `node:sqlite`. It binds the ports itself. Engine-facing types (`ISdk`, `ApiRequest`, `TriggerAction`) come from `src/engine/types.ts` — this repository owns them; there is no external SDK package.
- **State**: `SqliteState` (`src/engine/inproc/state.ts`), one file at `AGENTMEMORY_SQLITE_PATH` (default `<data-dir>/agentmemory.sqlite`). Reach it as `StateKV` over the scopes in `src/state/schema.ts`. Every row written or deleted, by any path, bumps its scope's write generation (`StateKV.writeGeneration(scope)`, `state::write-generation`), so an in-memory view of a scope knows when it is stale; the counter starts at 0 when the store opens.
- **Ports**: REST 3111 is the anchor (`III_REST_PORT`); streams is REST+1 and the viewer REST+2. `--instance N` shifts the whole block by 100; N is an integer 0..624 (`MAX_INSTANCE`, `src/cli/instance-port.ts`), and any other value exits 1 rather than falling back to 3111.
- **Build**: TypeScript → ESM via tsdown, output to `dist/` and, for the 12 hook entries, to
  `plugin/scripts/*.mjs` — those are committed build output, and tsdown gives them mode 755 for
  their shebang. Regenerate them with `npm run build`; never hand-edit one or reset its mode.
  An installed plugin runs its own cached copy, and `claude plugin update` skips any update
  that leaves `plugin.json`'s version unchanged. A hook change therefore reaches Claude Code
  only after `claude plugin uninstall` and then `claude plugin install`.
  The local embedder's worker is its own entry, `dist/local-worker.mjs`, which `local.ts` loads
  from beside its bundle (from source under tsx, `local-worker.ts`); keep the two in one output
  directory.
- **Backups**: file-backed `mem::backup` and `mem::backup-sweep` serialize their work and
  run `VACUUM INTO` and integrity checking on `dist/backup-worker.mjs`. Snapshot counts describe
  the copy: live writes can continue while it is made. The in-memory Engine uses the synchronous
  fallback. An interrupted worker's temporary file is removed when its exit is observed; a daemon
  crash can leave it behind.
- **Test**: vitest, in three projects (`vitest.config.ts`): `npm test` runs `shared` and `isolated`,
  `npm run test:integration` runs `integration` against a live daemon. A file shares one module
  graph per worker (`shared`, `isolate: false`) unless it calls `vi.mock`/`vi.doMock` or is in
  `FRESH_MODULES`; add a file there when it asserts on state a module captures at import, such as
  `config.ts`'s `DATA_DIR` from `$HOME` or `_env.ts`'s env-file cache. Under `CI` every file is
  isolated, so a leak cannot turn another file's assertion green unnoticed. `tmp/**` and
  `.claude/**`, where scratch and agent worktrees live, are excluded. Outside `CI`, vitest's
  `experimental.fsModuleCache` keeps transformed modules in `node_modules/.experimental-vitest-cache`
  between runs; it writes without fsync, so the config drops any entry whose metadata does not parse
  before the run, and `npx vitest --clearCache` empties it
- **Runtime floor**: the Engine and its packages need Node >=22.13 — `node:sqlite` is unflagged from 22.13, so anything older fails at import. CI runs 22/24/26 on ubuntu only: the daemon runs on the Operator's Linux machine, so do not add a macOS or Windows leg, nor re-add a Node 20 leg. `integrations/filesystem-watcher` is a separate process that never imports `node:sqlite`, so its `>=20` stands.

## Consistency Rules

**When adding or removing MCP tools, you MUST update ALL of the following:**
1. `src/mcp/tools-registry.ts` — tool definition + `getAllTools()` array
2. `src/mcp/server.ts` — handler case in the `mcp::tools::call` switch
3. `src/triggers/api.ts` — REST endpoint registration
4. `src/index.ts` — function registration + endpoint count in the log line
5. `test/mcp-standalone.test.ts` — per-group tool count assertion
6. `test/tool-count-consistency.test.ts` — `EXPECTED_TOOL_COUNT`
7. `plugin/.claude-plugin/plugin.json` — tool count in description
8. `npm run skills:gen` — regenerates the counts and tables in `plugin/skills/*/REFERENCE.md`

**When adding REST endpoints, you MUST update:**
1. `src/triggers/api.ts` — endpoint registration
2. `src/index.ts` — endpoint count in the log line
3. `npm run skills:gen` — regenerates the endpoint count and route table

**When bumping version, you MUST update ALL of the following:**
1. `package.json` — version field
2. `src/version.ts` — VERSION constant and type union
3. `src/types.ts` — ExportData version union
4. `src/functions/export-import.ts` — supportedVersions set
5. `test/export-import.test.ts` — version assertion
6. `plugin/.claude-plugin/plugin.json` — version field
7. `plugin/plugin.json` (when present) — version field

**When adding new KV scopes:**
1. `src/state/schema.ts` — add to the KV object
2. `src/types.ts` — add the corresponding interface

**When adding an extraction field to `SemanticMemory`:** keep the XML shape in `SEMANTIC_MERGE_SYSTEM` (`src/prompts/consolidation.ts`) and the parser in `consolidateSemantic` (`src/functions/consolidation-pipeline.ts`) in step, and make `recallSemanticFacts` (`src/functions/semantic-recall.ts`) honour it. A keyed Fact (`subject`, `relation`, `object`, `project`) supersedes the same project's matching key when its object changes. A row closes (`isLatest: false`, `supersededBy`) only when no other key survives; Recall and Reflect skip closed rows. Recall matches a query term (stopwords dropped, edge punctuation stripped) only at the start of a word in the fact, returns nothing for a query of stopwords alone, and runs the near-twin cap over the top `CAP_POOL` (50) project facts by score, never the whole store (#373). It reads the live facts through `semanticFactIndex()` (`src/functions/semantic-fact-index.ts`): slim entries plus a word index, kept in memory per `StateKV` and rebuilt by paging the scope only when `KV.semantic`'s write generation changes, then re-reads with `kv.get` just the facts it returns and drops any now deleted or closed. A field recall honours must be carried in `IndexedFact` (#374).

**Fact aliases** are derived by Consolidation, not extracted as XML. With `AGENTMEMORY_FACT_ENTAILMENT_MODEL_DIR` set to an absolute local checkpoint directory, a new keyed Fact can join a single explicitly same-project candidate with the same normalized object and sufficient word overlap, after bidirectional entailment against the candidate's primary wording. The worker never downloads a model; an absent, unavailable or uncertain verdict leaves the near-duplicate separate. A silent worker times out after 10 seconds and disables verification until restart. Consolidation uses `StateKV.replaceIfEqual()` to compare the whole verified candidate and write its alias in one SQLite transaction; a changed or missing candidate leaves the incoming Fact separate, even when timestamps match. `aliases` stores the additional keys and wording in the same row. A changed object detaches the matching key; if the primary changed, promotion copies only the surviving alias's key and wording. Recall scores by the best matching member, compares all tied wordings in the near-twin cap, and returns a row only once. Queried Recall drops a loaded row if none of its winning wordings still exists. Exact text on a different key also requires verification before grouping. Exact text and key lookup recognize stored aliases even with the verifier disabled. Import and snapshot restore reject malformed aliases before replacing rows; Recall and Consolidation ignore malformed aliases already stored, including ones received by mesh.

**When adding a field that Decay reads or writes (strength, lastAccessedAt, lastDecayedAt):**
1. `src/types.ts` — `SemanticMemory` and `ProceduralMemory`
2. `applyDecay` in `src/functions/consolidation-pipeline.ts` and `repairDecay` in `src/state/startup-maintenance.ts`, which must agree on the period count

**When adding new audit operations:**
1. `src/types.ts` — add to AuditEntry.operation union type

## Code Patterns

Engine-facing types come from `src/engine/types.ts` (`ISdk`, `ApiRequest`, `Response`, `TriggerAction`), never from a package. Each module exports one `registerXFunction(sdk: ISdk, kv: StateKV)` that `src/index.ts` calls at boot.

### Function Registration
```typescript
sdk.registerFunction(
  "mem::your-function",
  async (data: { ... }) => {
    // validate inputs
    // do work via kv.get/kv.set/kv.list
    // record audit via recordAudit()
    return { success: true, ... };
  },
);
```

### REST Endpoint Registration
```typescript
sdk.registerFunction(
  "api::your-endpoint",
  async (req: ApiRequest<YourBody>): Promise<Response> => {
    const authErr = checkAuth(req, secret);
    if (authErr) return authErr;
    if (!req.body?.requiredField) {
      return { status_code: 400, body: { error: "requiredField is required" } };
    }
    const result = await sdk.trigger({
      function_id: "mem::your-function",
      payload: pickFields(req.body, ["requiredField", "optionalField"]),
    });
    return { status_code: 200, body: result };
  },
);
sdk.registerTrigger({
  type: "http",
  function_id: "api::your-endpoint",
  config: {
    api_path: "/agentmemory/your-path",
    http_method: "POST",
  },
});
```
`pickFields` forwards the named fields unchanged and never the raw body; when a field needs
parsing or a 400 on a bad value, build the payload literal instead (see `api::consolidate`).
Auth is the inline `checkAuth(req, secret)` above, which is what nearly every endpoint in
`src/triggers/api.ts` does. A `middleware_function_ids: ["middleware::api-auth"]` on the
trigger is the minority form — follow whichever the endpoints around yours use, and do not
put both on one endpoint.

### Request guard
`guardRequest()` (`src/security/request-guard.ts`) runs first in both the REST server
(`src/engine/inproc/sdk.ts`) and the viewer proxy (`src/viewer/server.ts`). A request other than
GET/HEAD/OPTIONS is rejected 403 when it carries an `Origin` that is neither loopback nor a
`VIEWER_ALLOWED_HOSTS` entry, and 415 when its `Content-Type` is not `application/json`; no
`Origin` passes, so hooks, the CLI and the MCP shim are unaffected. REST alone also answers 403
to a `Host` that is not `localhost`, `127.0.0.1`, `[::1]`, the bind host or a
`VIEWER_ALLOWED_HOSTS` entry (DNS rebinding). Every client that POSTs must send
`Content-Type: application/json`. No secret is generated: a fresh install works unchanged.

The live stream follows the same rules. The streams port (3112) refuses a WebSocket upgrade
whose `Origin` fails `guardUpgrade()` (403, a GET the method-gated guard would pass) and, when
`AGENTMEMORY_SECRET` is set, one without `Authorization: Bearer <secret>` (401). No web page
connects to it: the viewer page opens `/agentmemory/live` on its own origin, and the viewer
server (`relayLiveStream` in `src/viewer/server.ts`) applies the Host and Origin checks, requires
the inbound bearer on a non-loopback bind (a browser carries it as the second subprotocol,
`["agentmemory-bearer", base64url(token)]`), and relays `mem-live`/`viewer` only, adding the secret
upstream. Observe and compress publish to the `viewer` group alone; there are no per-Session
stream groups.

### Observation deduplication
`DedupMap` (`src/functions/dedup.ts`) hashes the complete input and output with the Session,
hook type and tool name; its five-minute in-memory window retains hashes, not payloads.
Distinct long Observations sharing a prefix are stored; exact repeats within the window deduplicate.
Tool execution attribution (`agent_id`, `agent_type`) distinguishes otherwise identical calls. Dedup runs before the existing privacy sanitization and does not change what gets stored.

Tool success and failure hooks retain optional `agent_id` and `agent_type` as `executionAgentId` and `executionAgentType` on Observations, separately from the isolation `agentId`; each original is a nonempty string of at most 256 characters and is omitted if privacy sanitization changes it. These top-level metadata fields are excluded from image extraction, not from the sanitized payload. Synthetic and LLM Compression preserve them. Full export/import and snapshots carry stored Observation fields; transcript JSONL import and replay do not reconstruct this attribution, and identity discarded before capture cannot be recovered.

### Observation redaction
`mem::observe` scrubs structured payload values before capture, preserving their shape and
redacting strings under secret-named keys. `stripPrivateData()` also scrubs JSON-shaped secret
assignments and an unclosed `<private>` block through the end of the text. This is defensive
redaction, not a guarantee that every possible secret format is detected.

`AGENTMEMORY_OBSERVATION_REDACTION_FILE` optionally names an Operator-controlled UTF-8 JSON
array of up to 128 nonempty, case-sensitive literal strings, at most 64 KiB in total. Each
new automatic Observation's `data` text and object keys are redacted before storage and
Compression; encoded image strings with valid format signatures and endings are not altered only
when the whole string has valid Base64 syntax and, for a data URI, an image MIME and Base64 header
without extra metadata. Other image-like strings are treated as text and are not saved as images.
When rules are configured, attachment selection validates values before literal redaction and
skips unsaveable paths so they do not mask a valid encoded attachment.
Canonical hook fields and synthetic descriptions read the original keys from the privacy-scrubbed
payload, then literal-redact their values. `RawObservation.syntheticDescription` carries only the
resulting `{ title, narrative }` through parked Compression jobs, including restart and degraded
fallback; it is not sent to the LLM. With rules active, `null` records that no description was
found, preventing a redacted key from becoming a hook field. Older jobs without the field use the
sanitized raw payload instead.
Read-only tool classification uses the fields before
literal redaction so matching a key or value does not change the classification. The tool error still supplies output when scrubbing
leaves no tool output. Colliding redacted keys retain all values, and redaction never joins
surviving text into a configured literal.
An unset variable leaves capture unchanged; an invalid or unreadable file rejects capture without
blocking Recall. REST returns a generic 503 diagnostic; a validated request records its arrival
before this check and settles on rejection. REST checks before queueing and the registrar checks
again when processing, including retries. Concurrent reads of the same rules file share only the
in-flight read, preserving queue admission order; later reads reload it so repairs take effect.
An acknowledged queued Observation waits for valid rules instead of being dropped. The in-memory retry queue may hold unsanitized payloads. Rules do not rewrite stored data, redact image content, cover Observation
metadata outside `data`, imports, or explicit Memory and Lesson saves; exact matching is not a
general personal-data filter.

### Observations on a full disk or a locked database
Telemetry hooks never retry, so the daemon keeps what it can. When an Observation's row write
hits a full disk or `database is locked` (another connection holds the write lock; the store
sets no busy timeout, since a synchronous wait would stall the whole daemon), or its image file
hits a full disk, `api::observe` answers 202 `{queued: true}` and holds it
in `ObserveRetryQueue` (`src/functions/observe-retry.ts`): in memory, capped at 64 MiB, and
replayed every 30 s until a write succeeds. While anything is queued, Observations arriving later
queue behind it so each Session stores them in arrival order (one already writing when the first
write fails may still store ahead of it); past the cap one is dropped (500), never
written ahead of the queue. A failure after the row is stored is never queued, since replaying
it would duplicate the row. Session-cap eviction runs only after the row is stored, and its
errors are logged, not returned. It counts the Session's rows with `StateKV.count()` before
listing them, and lists and sorts victims only when the count exceeds the cap. A daemon restart
before a write succeeds loses the queue.
`GET /agentmemory/health` carries `capture: { lastArrivalAt, lastStoredAt, oldestPendingAt }` (ISO
or `null` since boot; `src/telemetry/capture.ts`): arrival is stamped by `api::observe` once the
body validates, before any work, and stored by `mem::observe` right after the row write, so the
queue's replay counts too. `oldestPendingAt` is the arrival of the oldest Observation still being
handled, the retry queue's included; a stored, deduplicated, skipped or dropped one settles.
An `oldestPendingAt` that keeps aging is a wedge, even while other Sessions store; `null` with no
arrivals is an idle Operator.

### Lesson saves with the daemon down
A `memory_lesson_save` through `agentmemory mcp` (`src/mcp/standalone.ts`) that cannot reach the
daemon (failed probe, connection error, timeout, gateway 502/504) is written to
`~/.agentmemory/lesson-queue/`, one file per save, capped at 256 KiB in all
(`src/mcp/lesson-queue.ts`), and the tool replies `queued: true`; a full queue is reported as a
failure. Every tool call that reaches the daemon first replays the queue oldest first: a 4xx
other than 401, 403, 408 or 429 drops the entry with a stderr line; any other failure stops the
replay and keeps the rest. The
concurrent shims of several Sessions share the directory: a replay claims each file by rename,
and a claim older than 60 s is taken over. A save that timed out after the daemon stored it
reinforces that Lesson on replay. A `memory_save` using the shim's local fallback instead
replies `localOnly: true` for the returned local ID; the daemon save is unconfirmed, so check
the daemon before saving again. The local fallback is not queued.

### Auto-forget scope and image references
`mem::auto-forget` compares contradictions only when project, Global marker and agent ID
match, including missing values. `AUTO_FORGET_INTERVAL_MS` must be a positive integer no
larger than Node's timer limit (2,147,483,647 ms); invalid values warn and fall back to one hour.
Auto-forget and retention release a Memory's image reference after its indexed delete succeeds.
A failed release is logged without blocking deletion bookkeeping; it may leave an unused image.
Concurrent deletion locking is outside this contract.

### Memory writes and provider recovery
`MEMORY_WRITE_LOCK` (`src/state/memory-utils.ts`) serializes Memory saves, deletes,
relations, evolution, and auto-forget demotion. Before demoting, auto-forget rechecks both
live rows under the lock and reports only completed demotions; dry runs report snapshot matches.
Mesh receive, mesh sync and heal hold the same lock across each Memory write and its index update.
Heal rechecks the stored supersession edge under the lock before demoting.
Consolidation checks the predecessor again under the lock after the provider call. Release the
lock before graph eviction. Import and snapshot restore keep their own replacement semantics.
Eviction decrements image references after deleting the row and logs a failed release without
skipping bookkeeping.
`ResilientProvider` admits one half-open probe per operation after acquiring a provider slot.
The reservation lasts until the call settles; busy and content-filter responses release it,
and probe generations discard stale completions. An open circuit rejects before waiting for a slot.

### Stale Session recovery
`mem::evict` keeps a successfully recovered Session that had Observations, so backups can
still enumerate its Observation bucket and preserve its project. Empty stale Sessions are
still evicted only after rechecking their Observation bucket under capture's `obs:<sessionId>`
lock, held through Session deletion; recovery and model work stay outside that lock. Existing
orphaned buckets are not repaired. The same sweep still applies its
Observation eviction rules after recovery, using the Session's refreshed graph watermark for both
candidate selection and the locked deletion check. A dry run counts only stale Sessions whose
Observation bucket was read successfully and found empty. A failed stale-Session scan protects
its Observations for that sweep; a dry run does not assume a recovery would cover them. It
projects synthetic Compression of raw Observations seen in the stale-Session recovery scan for
project-cap counting, without storing them or calling providers. A compression failure stops that
Session's projection, as in apply; existing coverage still governs preview deletion candidates.

### Replace import
`mem::import` validates section shapes, size limits and keyed fields used by import indexing
before any store mutation. Rows without string keys are dropped and counted in `invalid`, so
legacy keyless Session stubs do not prevent restoring the rest. Access logs and legacy Memory
session IDs retain their normal normalization. This preflight does not make replacement transactional.

### Facet cleanup
Ordinary hard deletes of Observations, Memories and Lessons use `deleteWithFacets()`
(`src/functions/facets.ts`), which serializes deletion with Facet tag and untag mutations and
best-effort removes Facets for the IDs actually deleted. It caches a per-`StateKV` target-to-key
lookup, rebuilding in pages when `KV.facets`'s write generation changes; successful cleanup
updates the cache without a rescan. A later tag on a missing ID remains allowed. Import and
snapshot restore hold the same Facet lock around their Facet mutations, while retaining their
replacement semantics; this is not an orphan sweep. Memory writers take `MEMORY_WRITE_LOCK`
before the Facet lock.

### Relation backups
Full exports and snapshots carry Memory relations with their original storage keys, including legacy
`rel_` keys. Replace import and snapshot restore replace that scope when the backup contains it;
older backups without a `relations` section leave the scope untouched. Import and snapshot restore
validate relation entries before replacing any scope, preserve present endpoint values as stored
(including explicit nulls and non-strings accepted by mesh), retain string relation types, map
non-string types to `related`, and omit nonnumeric or nonfinite confidence from backup data without
changing the source row. `StateKV.listPage` returns complete SQLite keys, including embedded NULs,
so those keys remain valid paging cursors and can be restored exactly. Its first page includes the
empty key; a supplied cursor, including `""`, is exclusive.

### Graph Eviction
Every path that hard-deletes Observations or Memories (`mem::evict`, `mem::observe` session-cap
eviction, `mem::auto-forget`, `mem::forget`, `mem::retention-evict`, `mem::governance-delete`,
`mem::governance-bulk`) calls `evictGraphForSources(kv, ids, functionId)`
(`src/functions/graph-eviction.ts`) after the rows are gone, in place of
`unlinkObservationNodes`. It removes each Entity and Relation whose Provenance is non-empty,
below `getMaxSourceObservationIds()`, and names no stored Observation or Memory, with its
incident Relations, every `gidx`/name/edge-key/degree/edge-history row and the Graph Snapshot
counts. It decides and deletes under `GRAPH_WRITE_LOCK`, which every graph writer
(`persistGraphDelta`, temporal-graph, cascade, file-node merge, mesh sync) also holds; it never throws,
and is audited as `delete` with `resource: "graph"`. Candidates come only from the evicted
sources' obs-node rows: there is no sweep, so records orphaned before this existed stay on
disk. Import `replace` and snapshot restore rewrite the graph from their own file and do not
call it.
Graph extraction is off by default and bought no Recall (#420). With it off, startup
maintenance deletes every `mem:graph:*` row once (`deleteGraphRows`,
`src/state/startup-maintenance.ts`, marker `graph-rows-deleted:done` in `KV.config`, audited
`delete` with `resource: "graph"`, under `GRAPH_WRITE_LOCK`); with it on, the graph is kept.
The boot graph-index backfill runs only with extraction on, so it never arms rows being deleted.
The delete leaves each Session's `graphExtractedThrough`: turning extraction back on builds the
graph from new Observations only, and the history stays unextracted.

### Reflect
`mem::reflect` (`src/functions/reflect.ts`) records a hash of each cluster's inputs in
`KV.config` (`reflect:inputs_…`) after a pass whose reply yielded at least one Insight and was
not cut short by the run's 50-Insight cap, and makes no LLM call for a cluster whose hash is
unchanged; an empty or unparseable reply (the noop provider's included) leaves it to retry. The prompt lists the cluster's top 10 existing Insights with ids
(`EXISTING_INSIGHT_LIMIT`, reserved out of the prompt budget); the model may mark a new
Insight `reinforces="<id>"`, which reinforces that Insight when the id is a live Insight of the
same project and concept set (`insightClusterKey()`, `src/functions/insight-merge.ts`) and
otherwise writes a new one. No lexical similarity is involved. `collapseInsights` in
`src/state/startup-maintenance.ts` ran once (`KV.config` `insight-collapse:done`), keeping the
top `INSIGHTS_PER_CLUSTER` (5) per cluster and folding the rest into their nearest survivor.
A project's Reflect reads a Semantic Fact only when every cited Session that still exists is
that project's (`factBelongsToProject()`), so a fact shared across projects feeds none of them;
`deleteMisscopedInsights` in startup maintenance ran once (`insight-project-scope:done`),
deleting each project Insight that cites a fact the rule rejects.
Measurements and rationale are in `docs/research/record-kind-counts.md`.

**Insight identity** includes the project and normalized content. A legacy content-only id is
reinforced only in its own scope. `mem::reflect` counts only attempted clusters in
`clustersProcessed`, reports `clustersFailed`, and reports failure when all attempts fail.
Scheduled consolidation retries a project on any cluster failure; unchanged clusters stay cached.
For each of up to 20 clusters, the standalone MCP shim budgets the largest locally resolved
provider deadline for the primary and each configured fallback. It adds 15 s for other work
and caps the total at 2,147,483,647 ms. The budget considers the regular LLM deadline
(default 60 s, minimum 15 s), including the shared setting's provider-specific parsing, a valid
`OPENAI_TIMEOUT_MS`, and the enabled Agent SDK's deadline (default 180 s). Reflect uses the deadline-only dispatcher
so Node's independent header timer cannot cut the request short. Streaming idle deadlines
and a remote daemon's different configuration can still outlast this outer deadline. The
health probe and `memory_consolidate` deadlines are unchanged.

### MCP Tool Handler
```typescript
case "memory_your_tool": {
  // validate args with typeof checks
  // parse CSV args: args.field.split(",").map(t => t.trim()).filter(Boolean)
  const result = await sdk.trigger({
    function_id: "mem::your-function",
    payload: { ... },
  });
  return { status_code: 200, body: { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] } };
}
```

`memory_save` uses `normalizeList()` (`src/mcp/normalize-list.ts`) for `concepts` and `files`
on both MCP paths; it accepts CSV or arrays of strings. The stdio transport exits cleanly
when its output pipe closes.

### Injection Gate
Prompt-submit Injection (`mem::prompt-context`) is reranker-gated through `gateByRelevance` and fails open to the BM25 selection (`src/functions/prompt-rerank.ts`; `AGENTMEMORY_PROMPT_RERANK`, `_URL`, `_MIN`, `_TIMEOUT_MS`, capped at 1000 ms to stay inside the hooks' 2500 ms `INJECT_TIMEOUT_MS`, `src/hooks/_missed-injection.ts`, `docs/benchmarks/2026-11-18-prompt-submit-inject-wait.md`). Its cooldown and counts are reported under `/diagnostics` `injections` as `injection-gate`; `mem::smart-search` is not gated, nor is a Memory admitted by `withShadowingMemories` (Memory shadowing below). The reranker scores only the 10 best BM25 candidates (`GATE_POOL`, `src/functions/prompt-context.ts`): its latency grows with the pool, and a failed gate falls back to every candidate. A reply that does not score every candidate exactly once is malformed and falls back. One Lesson can take one of the 3 places: the best BM25 match among this project's and Global Lessons that this Session has not been given yet, after the near-twin cap (`searchLessons()`, `src/functions/lessons.ts`), takes the pool's last place, so the pool stays at 10. It is injected only when the reranker scores it at least `AGENTMEMORY_PROMPT_LESSON_MIN` (0.5), higher than the Observation floor because about half the Lessons above it bear on the prompt (`docs/benchmarks/2026-11-11-prompt-submit-lessons.md`). When the gate is off or failed, no Lesson is injected. An Empty Injection whose gate scored a non-empty pool and passed nothing is also counted in `/health` `recall.gateRejectedInjections`, a subset of `emptyInjections`, so an alert can tell "nothing relevant" from a Recall fault. It is on by default and its default host is unreachable from CI, so `vitest.config.ts` and the eval sandbox set `AGENTMEMORY_PROMPT_RERANK=off`; a test that exercises the gate stubs the endpoint with a local `node:http` server.

### Prompt-context queue
`api::prompt-context` answers a Harness Message (`isHarnessMessage()`) with empty context before the queue, and neither counts nor records it as an Injection. A turn whose query (`queryFor(prompt, reply)`) is under `MIN_PROMPT_WORDS` (3), such as a bare slash command or a terse prompt with no usable `reply`, is answered the same way, but adds 1 to `/health` `recall.belowFloorTurns` (reset on restart; `isBelowWordFloor()`, `src/functions/prompt-context.ts`). So `recall.emptyInjections` reflects only turns Recall searched. Every other turn runs through one `ShedQueue` (`src/functions/shed-queue.ts`): Injections run one at a time in arrival order, and one that waited longer than the hook's `INJECT_TIMEOUT_MS` is answered 503 without being computed, since its hook has already given up. Served together, a burst of Sessions finishes together and every first Injection is late; served in turn, the first ones answer in time. `capBehindNewer` finds its candidate pairs by prefix filtering (a pair at `RESTATEMENT_OVERLAP` shares a token among the first `floor(size / 2) + 1` of each set's tokens, rarest first) and caps exactly the pairs the pairwise scan did; the all-pairs scan was 157 of a 215 ms request on a 20,000-Observation store. Measured with `npm run eval:burst` in `docs/benchmarks/2026-11-13-session-burst.md`: a 32-Session burst's first Injections in time rose from a median 7 to 21 of 32. Session start (`mem::context`) is not queued.

### Terse prompts
A terse prompt ("go ahead", "2": under 3 content words, `isTersePrompt()` in
`src/utils/terse-prompt.ts`, the same rule the replay eval scores with) answers the Agent's last
reply. For one, the `prompt-submit` hook reads that reply, the text blocks after the last tool
result and after the last typed Operator turn (`isOperatorTurn()`, `src/utils/operator-turn.ts`,
shared with the replay eval), from the last 256 KiB of `transcript_path` (`lastAgentReply()`,
`src/hooks/_last-reply.ts`) and sends its last `MAX_REPLY_QUERY_CHARS` (1000) as `reply`; a
transcript unread within 200 ms sends the prompt alone. `api::prompt-context` whitelists and re-caps `reply`, and `mem::prompt-context`
searches and gates on the prompt plus that reply only when the prompt is terse, so a substantive
prompt's query is unchanged. The Injection Gate scores only the first `RERANK_QUERY_CHARS` (500)
of that combined query, so for a terse prompt it sees the prompt and the start of the reply tail.
Measured in `docs/benchmarks/2026-11-08-terse-prompt-query.md`.

### Model reply lists
`getXmlChildren()` (`src/prompts/xml.ts`) keeps list items separate when a model closes one
with the wrong tag. It drops the trailing mismatched close from that item and preserves inline
markup in correctly closed items. This applies to new replies; it does not rewrite stored records.

### Session Summaries in Injection
A partially successful chunked Summary keeps its useful merged content but caps `coveredThrough`
at the earliest failed chunk's earliest Observation, or the oldest Observation awaiting Compression
if earlier. A failed chunk remains retryable on unchanged input. When pending Compression was
verified to be the sole blocker, unchanged Stops reuse the stored Summary without moving the
watermark; this reuse cache is process-local. Before reuse, Summarize re-reads the current Summary
and checks that row against the listed input. When an incremental fold fails or is oversized,
its full-scan fallback puts decisions from retained input first and appends exact-distinct prior
decisions, even if all input remains; a later successful fold can supersede them. Forced
rebuilds do not retain them this way. Summary publication and each Observation eviction share a
per-Session lock; eviction rechecks coverage inside it, while provider calls stay outside. Before
publication, Summarize rejects a result with `summary_changed_during_generation` if its predecessor
changed after the initial read, and reports `observations_evicted_during_summary` if a newly uncovered
Observation from its input has since been deleted. Either failure preserves the current Summary for a
later attempt. Retained Observations do not
block a partial Summary. Stale Session recovery uses the Summary written in the sweep for Eviction, retries uncovered rows on a
later sweep, and keeps the recovered Session with its retained Observations. An
explicit `coveredThrough` protects uncovered rows even past the stale-Session age cutoff.

After the gate, `renderWithSessionDecisions` (`src/functions/prompt-context.ts`) gives an
Observation hit that its Session Summary covers (`summaryCovers()`, the same `coveredThrough`
test Eviction uses) as that Summary's first 10 decisions, once per Session and recorded as a
`summary` ref. Each decision is cut to 600 chars with a trailing `…` (`cutDecision()` in
`src/functions/summarize.ts`, shared with session start). A Memory hit, a Lesson, an Observation the
Summary does not cover, and one whose Summary is missing, unreadable or has no decisions are
given as themselves. The decisions come first, one block per Session dated by its Summary's
`lastObservationAt`, the time of the last Observation it summarized (else `coveredThrough`,
else `createdAt`; never write time alone, which is milliseconds apart for Sessions summarized
together; a Summary written before the field existed keeps the fallback until its Session is
summarized again), and ordered newest first, under a header telling the Agent the rules still
hold, with their exact values, even where the current code does not follow them yet, and that
the newer of two conflicting rules holds. A Memory hit dated (`updatedAt`) after the oldest
rendered Session takes its place among the Sessions by date, so it is not rendered behind a
decision it may supersede; the header sits before the first Session block. Older Memories, Lessons and
Observations follow the Sessions. The top 3 are counted in rendered units from a 30-hit
search: a covered Session is one unit however many of its Observations hit.
The best-ranked covered Session given also triggers a search on its Summary's title and first 10
decisions (one search per prompt, since each is a full BM25 pass on the one search lane):
when the best-scoring other Session there scores at least 0.35 of the given Session's own best
hit, leads the runner-up by 1.25x and its Summary dates later, its decisions are given too, as
the amendment (`laterAmendment`), so at most one amendment is added. Memory hits, this
Session and any Summary already given are dropped before ranking. A failed amendment lookup
drops only that amendment.
At session start (`mem::context`) a Session Summary's block carries at most its first 10 decisions
(each cut as above) and 10 modified files, then `(+N more)`, so one large Summary cannot crowd
out the rest of the budget; its `summary` ref keeps every file. Summary blocks are ordered newest work first by the same date prompt submit uses (`decidedAt`), not by write time.

### Pinned rules
`mem::context` (session start; pre-compact posts the same `/agentmemory/context` at budget 1500)
places a `## Rules` block first, after pinned slots: this project's `type: "rule"` Memories
(`isLatest` only, newest first by `updatedAt`; a rule is an instruction the Operator gave that must
keep holding). Rule-typed Memories are the only Memories `mem::context` adds, and a Global Memory
or another project's rule is not shown. The Lessons Learned block follows it, still in its own
rank order. Together they hold at most 40% of the budget (`RULEBOOK_BUDGET_SHARE`, 600 tokens at
1500): rules fill it first, a rule too long for what is left being skipped, then the top-ranked
Lessons that fit; a Lesson that does not fit the share leaves the pinned prefix and sorts by
recency with the other blocks. A Semantic Fact whose text equals a rule actually pinned is
dropped. An exact-repeat save with a valid `type` (`mem::remember`) sets the existing Memory's
type, so re-saving a Memory as a rule pins it.

### Write tools and `project`
Write tools (`memory_save`, `memory_lesson_save`, the slot writes) describe `project` with
`PROJECT_WRITE_DESCRIPTION` (`src/mcp/tools-registry.ts`): leave it out, so the shim fills the
cwd's project; read and filter tools keep their own wording. `mem::lesson-save` refuses (400 over
REST and MCP) a `project` that no Session and no stored Lesson uses, and the shim appends the
current project to that error. `scripts/repair-lesson-projects.ts` moved the Lessons saved under
guessed names before the guard; it is a dry run unless given `--apply`.
A Lesson save whose content overlaps a live Lesson of the same project, or a global one, by
`RESTATEMENT_OVERLAP` (word-set Jaccard ≥ 0.5, `src/functions/recency-cap.ts`) reinforces the
closest one instead of writing a row, as an exact re-save does: it takes the new wording and
context and the union of tags, keeps its id, and is audited `lesson_strengthen` with
`reason: "re-discovery"` and `match: "restated" | "exact"` (#378).

### Recall audit excerpts
`mem::lesson-recall` and `mem::insight-search` store only the first 200 characters of a query in new audit rows; both search the full query. Existing audit rows are unchanged.

### Lesson recall candidates
`searchLessons` and `mem::lesson-recall` score against the full Lesson index, then rank only
eligible hits within their candidate budgets; deleted, foreign-project and (for recall)
below-confidence records cannot consume that budget. Recall scores BM25 once, normalizes against
the highest corpus-wide score, and retains its confidence/recency reranking. A fractional Recall
candidate budget admits its ceiling before the final page's normal `slice` truncation.
`searchLessons` still caps near-twins within its requested limit.

### Lesson retention
`mem::lesson-decay-sweep` lowers a Lesson's confidence by its `decayRate` per active week of
Project Time down to a floor of 0.05, reinforced or not, and never deletes a live Lesson for
low confidence (#376): a decayed Lesson sinks below the session-start top 10 of a project
with fresher ones, and stays recallable. The
sweep deletes only rows an earlier version marked `deleted`; a live Lesson goes only through
`memory_lesson_delete` or an import `replace`. Revisit deletion once #378's re-discovery audits show which Lessons
Agents re-learn. The Decay rule's `applyDecay`/`repairDecay` pair covers Semantic and Procedural
Memories, not Lessons.

### Supersession in Recall
`docs/supersession.md` maps each record kind and surface to its fixture; the rules it describes:
- **Near-twin cap** — `capBehindNewer` (`src/functions/recency-cap.ts`): of two hits whose text
  overlaps by word-set Jaccard ≥ 0.5, the older is capped at 0.99 of the newer's score. Lessons
  date by `lastReinforcedAt` else `createdAt` (an explicit re-save is the Operator restating it),
  Semantic Facts by `createdAt` (consolidation re-emits stale claims), Observations by timestamp
  (`capOlderNearTwins`, `src/state/hybrid-search.ts`) after the recency factor in both
  `mem::search` and `HybridSearch` (`mem::smart-search`, again after query expansion's merge),
  pairing only Observations of one project (their Session's, else its Summary's; unknown pairs
  within its Session). Session start (`mem::context`) caps the project's Lessons the same way
  before taking its top 10, and prompt submit before choosing its one Lesson candidate.
- **Memory shadowing** — `shadowedMemoryIds`/`newerAboveShadowed` (`src/functions/memory-shadow.ts`),
  in smart-search and prompt-context after their floors: an older Memory of the same type and
  Global marker sharing ≥ 2 distinctive terms covering 0.3 of the smaller term set sits directly
  below the newer one. Nothing is hidden. Prompt-context also admits a Memory hit the floor or gate left out
  (`withShadowingMemories`, `src/functions/prompt-context.ts`) when, among every Memory hit,
  injected ones included, it is the newest shadower of a passed Memory and nothing shadows it,
  and it is not yet injected; it goes directly above the first passed Memory it shadows, within
  the 3 results, and skips the gate.
- **De-indexing** — every path that sets a Memory `isLatest: false` (`mem::remember`, `mem::evolve`,
  `mem::consolidate`, `mem::auto-forget`, `mem::heal`, mesh receive and sync) calls
  `deindexSupersededMemory()`; every other path that writes a latest Memory (evolve, consolidate,
  `mem::auto-page`, mesh) indexes it with `indexNewMemoryVersion()` (`src/functions/search.ts`).
- **Keyed Semantic Facts** — see the `SemanticMemory` consistency rule; a keyed fact whose text
  matches an unkeyed one keys it when every Session that fact cites is this project's, so the
  corpus written before keys can be superseded without one project closing another's fact.

### Provider detection and doctor
LLM detection and doctor share `isPlaceholderKey()` (`src/utils/placeholder-key.ts`); a
placeholder cannot select a provider. `OPENAI_API_KEY_FOR_LLM=false` excludes the OpenAI
key from LLM detection, and doctor accepts `AGENTMEMORY_ALLOW_AGENT_SDK=true` as a fallback.
Doctor checks provider readiness against the freshly read file overlaid by the process environment
captured before CLI hydration, so an edited file is rechecked without losing shell overrides; its
missing-file and placeholder-file diagnostics remain separate. Doctor reports without prompting
when either terminal is not a TTY or `CI` is set; `--all` applies safe fixes but skips editor
fixes. A noop primary stays noop; other fallback chains skip placeholder credentials and expose
`describeImage` only when a provider supports it, trying capable providers in order. Scheduled
consolidation ignores placeholder keys but retains its explicit and legacy enablement rules.
OpenRouter embedding dimension lookup ignores a `:variant` suffix; an explicit override still wins.

### Vector space
Each `EmbeddingProvider` names the space its vectors live in (`vectorSpace`, default
`${name}:${dimensions}`; the local provider adds model and pooling). Boot compares it with the
one recorded under `KV.config` `embedding:vectorSpace` and, on any change or when none is
recorded, drops every vector so the fill pass re-embeds them (`dropMismatchedVectors`,
`src/functions/index-fill.ts`); until it finishes, the vector leg of Recall covers only what it
has re-embedded. Query text is embedded through `embedQuery()`
(`src/providers/embedding/index.ts`), which uses a provider's asymmetric query path when it has
one. `retrievalProfileFor()` (`src/providers/embedding/_retrieval.ts`) gives the local and
OpenAI-compatible providers each model's query and document prefixes (BGE v1.5 prefixes queries;
EmbeddingGemma 2 prefixes both) and, where its cosine scale differs from MiniLM's, its own
`minRelevantCosine`, which smart-search uses in place of 0.3. Calibrate a new model's floor as the
cosine that rejects the same share of random Observation pairs as MiniLM's 0.3, never against
eval labels (`docs/benchmarks/2026-10-20-embeddinggemma-2.md`). A non-empty document prefix is
part of `vectorSpace` (`withDocumentPrefix()`), so changing one re-embeds. Locally, BGE v1.5 pools
by CLS and EmbeddingGemma 2 runs q4. The local provider runs inference on a worker thread (`local-worker.ts`, ADR 0002), so it never holds the event loop.

The boot vector fill reads the inventory in bounded sequence pages and yields between
pages and during corpus and orphan scans. Each page closes its SQLite statement before
yielding; concurrent changes are rechecked before committing an embedding or pruning.

A Memory is embedded as one vector per chunk (`memoryChunkJobs()`, `src/state/memory-utils.ts`;
on unless `AGENTMEMORY_MEMORY_CHUNKING=false`): ~1200-char chunks with 150-char overlap, each
prefixed with the title and concepts, under ids `<memoryId>#<i>` when there is more than one.
BM25 still indexes the Memory whole. The fill pass embeds missing chunk ids, re-embeds any whose
text changed and prunes the orphaned ones, so toggling it needs no migration. Observations are not chunked.
Import, snapshot restore and replay index through `indexRecords()` (`src/functions/search.ts`),
which skips a job whose id already holds a vector for its text and session
(`hasCurrentVector()`, `src/engine/inproc/vectors.ts`, by the fill pass's `vectorMatchesText()`),
so re-importing an unchanged Memory costs no embed call.

### Date terms
`SearchIndex.add()` gives each record `@date:YYYY-MM-DD`, `@month:YYYY-MM` and `@md:MM-DD`
terms from its timestamp's local calendar day (`src/state/date-terms.ts`), in `termFreq` but
not `termCount`, so a query with no date scores as before. `search()` appends at most 5 of the
query's dates at weight 1.0: ISO dates (not inside a path or dated filename), month-day and
day-month with an optional year, and month-year. A bare month is not matched; `may` and the
short forms count only beside an ordinal, a year, or after "on". Bounded BM25 resolves the
stored instant with the date-range parser before taking its local calendar day; the index stores
only the date postings that differ from unbounded search. It merges base and added postings in
insertion order for ties. Each bounded date term skips postings removed or published after that
term started; previously scored contributions are not recomputed. The in-process Engine rebuilds
BM25 from content at boot, so there is no migration.

### Search and consolidation
Recall and Session listing accept `after` and `before` as explicit-offset ISO-8601 instants;
`after` is inclusive and `before` exclusive. Valid stored ISO date-times with a `T` or `t` separator
and no offset are interpreted as UTC for bounded Recall and Session ordering, retaining exact fractional
precision like explicit-offset ISO timestamps, including valid `24:00` end of day. Bounded Observation
recency and near-twin ranking use that same interpretation at millisecond precision; unbounded ranking
is unchanged. Other Node-parseable legacy timestamps use Node's millisecond result; stored records are not rewritten.
Invalid or reversed bounds are rejected. Recall uses the Observation timestamp or the record's
creation time; Session listing uses `startedAt`. Eligibility precedes candidate truncation and
Session paging, bounded Session pages sort by exact instant, and search rechecks loaded rows against
the bounds. Graph retrieval resolves ranked
candidates with one shared Session cache and stops when the eligible page is full. Omitted bounds
preserve the unbounded paths; explicit `expandIds` retrieval is not date-filtered.

`api::smart-search` and both MCP smart-search entry points reject a supplied `limit` that is not an integer; valid integers retain their existing clamping and omitted limits retain their defaults.

`mem::consolidate-pipeline` no longer extracts Procedural Memories; its `procedural` selector remains accepted and reports zero new procedures. Existing procedures remain available to skill extraction, reads, backups and mesh, and still undergo Decay and retention.

`memoryToObservation()` carries the saved Memory type as optional `memoryType` on full, compact and narrative `mem::search` results and smart-search results; `memory_recall` rendering is unchanged. Graph retrieval keeps an Observation's best score among paths returned from different start nodes. `mem::consolidate` serializes its own runs, counts failed model calls toward its ten-call budget, writes a successor before demoting its predecessor, and updates the index before the predecessor audit. A failed demotion can leave two latest versions; the write lock does not make both writes transactional.

### Search on the event loop
Search runs on the daemon's one event loop, which also answers `/livez` and the hooks. BM25
prefix expansion reads the vocabulary from buckets keyed by a term's first 2 characters, kept
current on every `add`/`remove` (`termsExtending()`, `src/state/search-index.ts`); never rebuild
or sort the whole vocabulary per search, which over ~477k terms held the loop for seconds after
each indexed Observation (#371). `mem::search` and `HybridSearch` score through
`searchCooperatively()`, which yields with `setImmediate` between query terms, and every 2048
postings inside one term's list or prefix expansion, once 10 ms of scoring has run, and ranks
exactly as `search()` (`ranked()` keeps only the top `limit` hits, ties in scoring order); a document removed while it yielded is left
out. `mem::search` also yields after BM25, after loading candidates and after the near-twin
cap. `capBehindNewer` skips a pair whose smaller word set is under half the larger, which can
never reach `RESTATEMENT_OVERLAP`. Lessons (`lessons.ts`), `mem::remember` and maintenance
still call `search()` synchronously, holding the loop for one scoring pass; yield with `yieldToEventLoop()`
(`src/utils/event-loop.ts`). Measured in `docs/benchmarks/2026-11-11-search-event-loop.md`.

A project- or agent-scoped `mem::smart-search` page widens its candidate window fourfold when
it has fewer scoped hits than requested and the window is full, up to 1,600 candidates. It tests
the scoped count before the relevance floor. Wider scores replace earlier ones for repeat hits;
when Session diversification drops a scoped hit, the union retains it and reapplies the near-twin
cap. Each request reuses its query expansion and embeddings across depths (`prepareSearch()`,
`src/state/hybrid-search.ts`); retrieval and ranking still run at each depth.

### Auto-compress
With `AGENTMEMORY_AUTO_COMPRESS=true`, `mem::observe` sends an Observation to LLM Compression
only when it has content and `isReadOnlyObservation()` (`src/functions/observe.ts`) is false.
That predicate keeps synthetic a successful `post_tool_use` of Read, Grep, Glob, LS, ToolSearch,
ListAgents, TaskList or TaskGet, and a Bash call whose every segment (split on `&&`, `||`, `;`,
`|`, `&`, honouring quotes) is a known read-only command (`READ_ONLY_COMMANDS`: cat, grep, rg,
ls, head, tail, wc, jq, `find` without `-exec`/`-delete`, read-only `git` subcommands, …), named
bare or under `/bin/` or `/usr/bin/`. Any stderr, interruption, file redirection (one to
`/dev/null` is allowed), command or process substitution, `$'…'` quoting, or unknown command
keeps it on the LLM path, as do failures, prompts, subagent results and edits. Widen the table
only with a command that cannot write or run another program under any flag, abbreviated long
options included; `sed` is absent because its script can do both. The `compress` field of the
"Observation captured" log says which path ran (`llm`, `llm-batch`, `read-only`,
`synthetic`).

An image goes alone to `mem::compress` (`llm`), since it needs the vision step. Every other
LLM-bound Observation takes `llm-batch` (`src/functions/compress-batch.ts`):
- observe parks the raw in `KV.compressPending` with reason `queued`, stores and indexes the
  synthetic record marked `awaitingCompression`, and enqueues it (`mem::compress-enqueue`) in an
  in-memory per-Session queue. `isAwaitingCompression()` (`src/functions/compress-synthetic.ts`)
  makes the Session Summary and graph extraction hold back for it as for an untitled row
- a queue flushes at `BATCH_MAX_ITEMS`, before it would pass `BATCH_MAX_CHARS`, after
  `BATCH_IDLE_MS` without a new item, and on `POST /agentmemory/session/end` (stop and real end);
  one Observation whose prompt alone passes `BATCH_MAX_CHARS` goes through `mem::compress`
- one call compresses the batch; each reply block `<observation id="…">` is validated on its own
  and overwrites its synthetic record and index entries. A missing, invalid or repeated block
  goes through `mem::compress` alone, since a repeated id may be one Observation forging
  another's record; a failed call, or a failed write of one record, parks the item as
  `compression_failed` for `api::recompress-orphans`, which leaves a `queued` entry alone for its
  one-hour grace
- boot re-queues every `queued` entry (`mem::compress-resume`), scanning in insertion-order
  pages and yielding during recovery. A job already queued or in flight, or handed to live
  capture during that scan, is not enqueued twice
- the limits are constants, not env knobs; change them only with a measured reason

With auto-compress on, the daemon retries parked compressions itself: `createRecompressSweep()`
(`src/functions/recompress-orphans.ts`) runs `mem::recompress-orphans` hourly with a limit
of 1,000, logging, never throwing, on failure, so a backlog left by a provider outage drains
without a REST call. `POST /agentmemory/recompress-orphans` triggers the same function with its
options (`limit`, `dryRun`, `requeueQuarantined`, `graceBypassBefore`), defaulting to 50. Ten
consecutive failures end a pass early, except when requeueing quarantined entries. The scan
reads bounded key-ordered pages and yields between them; an entry added behind its cursor waits
for a later pass. The function refuses a pass while another runs (`running: true`, 409
over REST; a dry run is never refused), and rechecks each target just before compressing it: one whose
Observation was evicted or forgotten is skipped and its parked entry dropped, so it is not
compressed back into existence.

### Receipts
With `AGENTMEMORY_RECEIPTS=true`, the `session-start`, `prompt-submit` and `pre-compact` hooks re-exec themselves detached (`--agentmemory-receipt`, `src/hooks/_receipt.ts`) after the Injection is answered. The worker pins the checkout as a commit under `refs/agentmemory/receipts/<session>/<ms>` (private index, untracked files included, ignored ones left out; the checkout itself is untouched), stats the transcript, and POSTs `/agentmemory/receipt` (`mem::receipt`, `src/functions/receipts.ts`). The daemon appends one NDJSON line per Session to `<data-dir>/receipts/<session>.ndjson`: per-scope counts and write generations, and sha256 of exact blobs of the project's and Global Memories and Lessons (`receipts/blobs/`). `prompt-submit` also carries the in-memory gate trace (query, BM25 candidates, pool, passed, injected) that `mem:injections` does not keep, matched to the receipt by the sha256 of the prompt and recorded as `null` on a mismatch. Facts, Summaries and Insights are counted, not snapshotted, so they are not exactly restorable (updates are in place). The directory stops growing at 256 MiB. Never on the critical path: a failed receipt is dropped.

### Hook Scripts
Hook scripts in `src/hooks/` are standalone Node.js scripts (no Engine import). They read JSON from stdin, make HTTP calls to the REST API, and exit. There are two patterns depending on whether Claude Code consumes the script's stdout:

`post-tool-use` takes output from `tool_response`, falling back to legacy `tool_output` when
the response is null or absent. Image extraction and truncation use the selected value.

- **Context-injecting hooks** (`pre-compact`, `prompt-submit`, `session-start`) write recalled context to stdout for Claude Code to inject. These MUST use `try/catch` with `await fetch(..., { signal: AbortSignal.timeout(N) })` — the script has to wait for the response before exiting, and the timeout is the only bound on hang time. `prompt-submit` injects only on Claude Code's `UserPromptSubmit` event, sends its observe fire-and-forget only after the awaited Injection, so the prompt is not indexed in time to match its own search, and then arms the exit timer. On a timeout, connection error or non-2xx reply they call `recordMissedInjection()` (`src/hooks/_missed-injection.ts`), which appends to the size-capped `~/.agentmemory/missed-injections.jsonl` that `/diagnostics` (`injections`) reports; an empty reply is not a Missed Injection.
- **Telemetry-only hooks** (`notification`, `post-tool-failure`, `post-tool-use`, `stop`, `session-end`, `subagent-start`, `subagent-stop`, `task-completed`) write nothing to stdout. These MUST use fire-and-forget `fetch(..., { signal: AbortSignal.timeout(N) }).catch(() => {})` paired with `setTimeout(() => process.exit(0), 500).unref()`. The unawaited fetch dispatches the request; the unref'd `setTimeout` force-exits the process after the request has been flushed to the local daemon's socket buffer (~500ms is enough for single-request hooks; use 1500ms for multi-request hooks like `stop` and `session-end` so all fetches have time to start, especially when `AGENTMEMORY_URL` points to a remote daemon). Without the `setTimeout` Node keeps the event loop alive waiting for any in-flight fetch to settle, which means the hook still blocks Claude Code's next-prompt boundary for up to the AbortSignal duration — exactly the bug fire-and-forget is meant to fix.

Hooks and the MCP shim name the project with `resolveProject()` (`src/hooks/_project.ts`): the main checkout's basename, shared by every worktree. The first repo to claim a basename (recorded in `~/.agentmemory/project-names.json`) keeps it bare; a later same-named repo gets a `-<6 hex>` suffix from its origin URL, or its common-dir path when it has no remote.

**JSONL import** (`src/replay/jsonl-parser.ts`): only valid timestamps set the Session's time bounds.
An undated Observation inherits the last timestamp, or the first timestamp for leading undated
lines. A wholly undated transcript uses one import timestamp.

### Agent SDK child sessions

The opt-in Agent SDK provider (`src/providers/agent-sdk.ts`) disables user, project and local
settings, passes no plugins or MCP servers explicitly, and sets `persistSession: false`.
Credentials supplied only through those settings' `env` are unavailable to the child; use the
process environment or the SDK's credentials file instead. Managed policies still apply: managed
plugins may run, so plugin-free use is not supported on such hosts, and a valid managed MCP
configuration can prevent the child from starting in strict MCP mode. Select a configured non-SDK
provider on managed hosts rather than weakening strict mode; existing fallback handling is unchanged.

## Coding Standards

- TypeScript, ESM only (`"type": "module"`)
- No code comments explaining WHAT — use clear naming instead
- Use `fingerprintId()` for content-addressable dedup, `generateId()` for unique IDs
- Parallel operations where possible (`Promise.all` for independent kv writes/reads)
- Input validation at system boundaries (MCP handlers, REST endpoints)
- REST endpoints must whitelist fields — never pass raw request body to `sdk.trigger()`
- Use `recordAudit()` for state-changing operations
- Timestamps: capture once with `new Date().toISOString()` and reuse
- Outbound LLM and embedding calls go through `fetchWithTimeout`, which honors the caller's
  timeout exactly. One deadline covers every retry and the read of the response body; with
  `{ idle: true }` it bounds only silence once headers arrive, each body chunk re-arming it.
  The OpenAI LLM provider streams (`stream: true`) under the idle bound, so a long reply that
  keeps writing finishes and a stalled one fails naming the chars received; a JSON reply from
  a server that ignores `stream` is still read. LLM
  providers fall back to `AGENTMEMORY_LLM_TIMEOUT_MS`, then 60s (the OpenAI LLM provider
  resolves `OPENAI_TIMEOUT_MS` first); embedding providers pass `EMBED_TIMEOUT_MS` (30s), so
  a hung embedder fails fast and the index fill backfills the row. A 429, 503 or 529 is
  retried after its `Retry-After` header, else its JSON body's `retry_after_seconds`.
  `AnthropicProvider` routes the SDK's requests through `fetchWithTimeout` with SDK retries
  off and maps the SDK's timeout to `ProviderTimeoutError`. The in-process Engine has
  no invocation timeout, so never reintroduce a ceiling that clamps that bound
  ([ADR 0001](./docs/adrs/0001-single-in-process-sqlite-engine.md)). Its requests go through
  its own `undici` Agent with `headersTimeout` and `bodyTimeout` 0, loaded on the first request
  and before its deadline is armed, since loading it is the costliest import for the many
  modules that never send one (`test/fetch-lazy-undici.test.ts`): Node's global dispatcher
  fails any request whose headers or body gaps pass 300 s (`fetch failed`), whatever the
  deadline. Keep `undici` on 7.x; 8.x needs Node >=22.19, above the 22.13 floor.

## Testing

- `npm run typecheck` must report 0 errors and `npm test` (2,050+ tests) must pass before a PR; CI runs both
- Mock pattern: hand-rolled fakes passed straight into the registrar, not module mocks. A `mockKV()` backed by a `Map<string, Map<string, unknown>>` implementing `get/set/delete/list`, and a `mockSdk()` holding a `Map` of registered handlers whose `trigger()` looks the handler up by `function_id` and calls it. `vi.mock` is reserved for `../src/logger.js` and `../src/state/keyed-mutex.js`.
- Test files go in `test/` with `.test.ts` extension
- Follow existing patterns in `test/lessons.test.ts` for function tests
- Every test and eval run survives being killed at any instant, a power cut included. A rerun of `npm test` passes whatever an interrupted run left behind. A runner that takes minutes or more saves each finished unit (a Session, a checkpoint, a measured setting, a question) as it completes and resumes past them on restart, so the Operator can stop it, take the broker back or lose power without losing finished work; a unit cut off midway reruns from its start. Its state lives under the repo's `tmp/`, never `/tmp` (tmpfs, emptied on reboot); whole-file state is written to a temp file, fsynced and renamed into place; an ndjson reader drops a torn last line rather than failing; a cache or checkpoint is trusted only once it is complete on disk
- `npm run eval:burst` (after `npm run build`) starts N Sessions together over a seeded 20,000-Observation store and reports first-Injection latency within the hooks' 2,500 ms, `/livez` and later prompts, 5 runs per `--label`; `--cli <cli.mjs>` runs a build copied aside, to compare two builds, and `--max-load` waits for an idle host (`eval/README.md`, Session burst). Latency depends on host load: compare arms at similar load, and record it
- Recall quality is measured by `npm run eval:coding-life` (after `npm run build`), which scores search, session-start and prompt-submit Injections separately against a throwaway daemon under `tmp/eval-sandbox/`; see `eval/README.md`. A change to Recall or Injection content reruns it and, when the numbers move, publishes a new dated scorecard in `docs/benchmarks/`
- `npm run eval:replay -- --projects=<dir>,...` replays the Operator's own `~/.claude/projects` transcripts into a throwaway daemon and scores each Goal line against an answer key derived from the transcripts, counting only turns the Operator typed (`eval/README.md`). `--llm` replays through the hook payloads into a daemon with LLM compression on, using the shell's OpenAI-compatible settings. `--llm-summary` does the same with compression left synthetic and summarizes at every Stop, so the daemon's fold logic runs as live; a run whose `summary.json` shows `failedSummarizeCalls` above 0 is not a measurement. It is not part of CI, and its output stays under `tmp/eval-replay/` because it quotes private transcripts; only aggregates reach `docs/benchmarks/`
- `npm run eval:decision-key -- --projects=<dir>,...` builds a frozen, LLM-extracted decision answer key from typed turns and AskUserQuestion answers only (`tmp/eval-replay/decision-key.json`, reused unless `--rebuild`); `eval:replay --decision-key` first adds every Session the key names to the replayed set (cap and min-turns do not drop it; it warns on stderr for any still outside) and then judges each Injection against it with cached verdicts and reports `decisionRecall` per surface over decisions from Sessions already replayed, counting the rest as `unreachable`, plus `promptSubmitByTurn` (delivered by any prompt-context Injection of the Session at or before the item's turn, since the last compaction) (`eval/README.md`, Decision key); with `--from-checkpoints`, `--attribute` labels each reachable item `no-summary`, `not-in-summary`, `beyond-render-cap` or `in-render-cap` from its origin Session's Summary. A save pass a `--decision-key` probe will read takes `--decision-key` too, so both load the same Sessions. Both files are private
- `eval:replay --external-corpus <file> --external-arm <arm>` (with `--from-checkpoints`) ingests commit, PR and issue text dated before each Session into the restored checkpoint, to measure whether it adds Recall value; `eval:external-corpus` builds the corpus and `eval:external-compare` tables the arms (`eval/README.md`, External text)
- `eval:replay --query-arm <arm>` (with `--reply-chars`, `--reply-scale`) shapes only the prompt-context probe's query from the previous Agent reply or prompt, to measure terse-prompt Injection before the hook changes; `summary.json` also carries `byProject` and a `typical` rollup excluding `--atypical`, and a change ships on the pooled number only when it does not lose on `typical`
- `npm run eval:fold-drift -- --store <checkpoint> (--sessions a,b | --longest N) [--decision-key <path>]` compares each Session's full summarize with a fold sequence over `--batch` slices and counts decisions lost, overall (lexical, and `missing(judged)` by the decision judge) and dropped by each fold or fallback; with a key it labels each key decision of an examined Session `never-captured`, `dropped-by-fold`, `dropped-by-fallback` or `kept`; it calls the configured LLM and writes `tmp/eval-fold-drift/`; `--one-pass` screens with the one-pass summarize alone; `--rescore <output.json>` re-judges a stored output's lists against a key without summarizing; `--resume <run.ndjson>` skips the Sessions a killed run finished; `--baseline <output.json> [--threshold N]` orders Sessions by the baseline's never-captured count and stops once the verdict is decided (`eval/README.md`, Fold drift)
- `npm run eval:arm -- --ref <git ref> --label <name> [replay flags]` builds the ref in a locked worktree and runs the save pass (resuming past failed summarizes) then the decision-key probe into `tmp/eval-arms/<name>/`; `npm run eval:compare -- <A> <B>` pairs two probes' decision items and prints both/A-only/B-only and the exact McNemar p on same-turn delivery, the by-turn pairing as a second line, and the other replay metrics, refusing a run with `failedSummarizeCalls` above 0 (`eval/README.md`, Decision-key A/B arms)
- `npm run eval:lesson-identity -- --store <copy>` lists Lessons unreachable under a stale project name (verified from checkout origins) and the Recall change from moving them in memory; read-only (`eval/README.md`, Lesson project identity)
- `npm run eval:resume-probe -- --projects=<dir>,... [--pilot]` scores real `SessionStart:resume` Injections from the dev split: a reader (`claude -p`, no tools or settings) gets the conversation since the last compaction, tail-capped, plus the control or a caller-supplied treatment `Arm`, writes its next action and open work, and a blind judge scores it against the transcript after the resume (correct, invented progress, missed work); `decideTreatment` is #610's pass/reject rule; `--pilot` runs 5 control resumes to cost a reader; rows and verdicts under `tmp/eval-resume-probe/` are private and resumable (`eval/README.md`, Resume probe); `npm run eval:resume-restated -- --mention TEXT` measures the chars #610's `skip-restated` arm (`eval/runner/resume-restated.ts`) removes, with no model calls
- `npm run eval:correction-key -- --projects=<dir>,...` builds a frozen, private key of Operator corrections from typed turns (`tmp/eval-corrections/correction-key.json`); `eval:replay --key <file> --rules-arm none|corrections|approved` (with `--from-checkpoints`) pins each earlier detected correction as a `type: "rule"` Memory in the treatment arm (`approved` pins only those a reviewer listed in `--approved-rules <file>`, which `npm run eval:rule-approval` writes, #646), and `eval/runner/correction-report.ts` audits the pinned rules for unsupported and stale ones (#600, `eval/README.md`, Corrections as rules; scorecard `docs/benchmarks/2026-11-30-corrections-as-rules.md`)
- Iterate on Recall with `npm run eval:suite -- --tier fast --against <label>` (~2 min: coding-life, PrecisionMemBench, LongMemEval sample; `full` adds replay). Every eval runner scores only the dev split by default; `--split holdout` or `all` (a published scorecard) needs `AGENTMEMORY_EVAL_HOLDOUT=<label>` and logs the look in `eval/holdout-ledger.ndjson`, which `eval:suite --holdout` does for you. `eval:suite --resume` keeps the benches its label dir already finished, refusing a run whose commit, tree state or Recall config differs; longmemeval, dolphinbench and beam take `--resume` too, and every eval state write goes through `eval/runner/durable.ts`. Never change the split salt or share in `eval/runner/split.ts`; see `eval/README.md`
- sdebench (AMB harness, boltons) results go in `docs/benchmarks/2026-10-18-sdebench.md`: one row per arm, rejected levers included, with dev and holdout totals. Read it before choosing a lever, so a tried one is not rerun; each arm also gets a row in `docs/experiments.md`
- `test/supersession.test.ts` records, per record kind and Recall surface, whether a newer claim beats the stale one; `docs/supersession.md` maps each cell to its test and follow-up issue. A cell where the stale claim still wins is `it.fails`: a fix flips it to `it` and updates its row in that table
- `npm run eval:supersession -- --instance <N>` (after `npm run build`) scores the stale-first rate per record kind and surface, the cells of `docs/supersession.md`, against a throwaway daemon; dev split only, outside `eval:suite`. A change that fixes a supersession cell reruns it and publishes a new dated scorecard in `docs/benchmarks/` (`2026-10-20-supersession.md` is the baseline); `eval/README.md` (Supersession) describes it
- CI gates Recall quality with `npm run eval:gate` (Node 22 leg only, BM25-only, ~10s): it always starts a fresh sandbox, never a live daemon, and fails with a per-metric diff when any metric in `eval/baselines/coding-agent-life-v2.json` falls below its floor minus the tolerance, or when the prompt-submit or session-start Injection p95 exceeds its `latencyCeilingMs` (500 ms, no tolerance; search is not latency-gated). A PR that moves those numbers on purpose updates that file and says why. `npm run eval:gate:rules` gates pinned-rule recall at session start and pre-compact the same way, over its own corpus (`eval/data/pinned-rules`, `eval/baselines/pinned-rules.json`); never append its Sessions to `coding-agent-life-v2`, where they shift BM25 scores for the gated questions

## Supported hosts

Claude Code and Codex CLI on Linux are supported. The Operator installs Claude Code support through the marketplace plugin
(`plugin/.claude-plugin/plugin.json`, which loads `plugin/hooks/hooks.json`, `plugin/.mcp.json`
and `plugin/skills/`). `agentmemory connect` (`installClaudeCode` in `src/cli/connect/claude-code.ts`)
wires only the MCP server into `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that is
set in the process environment); `connect claude-code` is kept as an alias. Build every path
into Claude Code's config with `getClaudeConfigDir()` / `getClaudeJsonPath()` in
`src/config.ts`; never join `homedir()` with `.claude` directly.
`agentmemory connect codex` registers the same MCP shim through the Codex CLI and adds
`SessionStart`, `UserPromptSubmit`, `PostToolUse`, and `Stop` to `$CODEX_HOME/hooks.json`
(default `~/.codex/hooks.json`). The hooks reuse the standalone scripts in `dist/hooks/`.
Codex's `SessionStart` also restores context after compaction. Set
`AGENTMEMORY_INJECT_CONTEXT=true` to enable Injection and review the hooks in Codex's
`/hooks` browser. Codex prompt Injection searches the typed prompt.
`CONNECT_FLAGS` supplies the CLI help and generated agent reference. Keep host setup limited
to Claude Code and Codex CLI on Linux.

## Relationship to upstream

This fork is deliberately divergent: `rohitg00/agentmemory` is where the code came from and
nothing more. Do not merge, rebase or cherry-pick from it, and do not restore a branch, tag or
file merely because upstream still carries it. `origin` carries `main` plus the branches of
live PRs — an inherited upstream branch is deleted, never tracked.
`main` changes only by merging a pull request: the GitHub ruleset `main` refuses direct pushes,
force-pushes and deletion.

In PR bodies, issues, comments and commit messages, write an upstream issue or PR as
`rohitg00/agentmemory#N`. A bare `#N` links to this fork, so it must only ever mean this
fork's own issue or PR.

Plugin distribution metadata (`homepage`, `repository`, marketplace sources, `plugin install`
and `skills add` commands) must name `possiblyneal/agentmemory-sqlite`. Installing from
upstream pulls upstream's 8 skills over this fork's 17. npm package metadata still names
upstream deliberately: this fork does not own those package names.

Nothing is published from here — there is no release workflow and `dist/` is gitignored, so
the only install path is clone → `npm ci` → `npm run build` →
`npm link`. Any doc that tells a user how to install must describe that path, never
`npx`/`npm install -g @agentmemory/*`, which resolve to upstream's code. The only files that may
quote those commands are the ones `test/consistency.test.ts` exempts; that list is the one place
exceptions live. `plugin/.mcp.json` and the entry `agentmemory connect` writes both run this fork's own
`agentmemory mcp` from `PATH`, which defaults an omitted `project` to the one resolved from its
cwd (`src/mcp/default-project.ts`; an explicit `project` or `scope: "global"` wins). Never point
either at the `@agentmemory/mcp` npm shim, which passes no project. The translated `READMEs/` were deleted rather than kept
stale — do not re-add translations without a way to keep them current.

`docs/upstream-issue-triage.yaml` scores every open upstream issue by severity and fix
difficulty. It is a survey of defects in the shared code lineage, used to pick what is worth
fixing *here* — it is not a backlog to merge from, and it is a dated snapshot, not a live
mirror. Refresh the row set from `gh issue list`; the `disposition`, `status`, `fixed_by`
and `wont_fix_reason` fields are hand-written verdicts, updated as fixes land here. Its rows
cross-link the open upstream PRs that claim to fix them; `docs/upstream-pr-triage.yaml`
covers the remaining PRs — the ones that reference no open issue — scored by whether they
land in code this fork carries. Both are read for the defect and the diagnosis, never for
the patch.

Every row in both files carries a `disposition`: `already-fixed` (verified against this tree;
`fixed_by`/`status` names the evidence), `wont-fix` (out of scope here — most often
upstream-only housekeeping, or code this fork does not carry: the iii engine, npm publishing,
Windows CI, the deploy tree, unsupported hosts, a third-party LLM or
embedding provider beyond the OpenAI-compatible, Anthropic and local paths,
non-English language support, or a multi-user feature (one Operator runs the daemon);
`wont_fix_reason`
says which), or `candidate` — the working set. A row that was opened against
this tree also carries `status`, whose leading token says what the read found
(`fixed-here`, `present-here`, `partly-present-here`, `unresolved`). No `status` means
unchecked: the note is still upstream's claim, not a verified defect.

## Current Stats (v0.9.29)

`test/consistency.test.ts` enforces the install-path rule above (with its own exemption list) and the MCP tool and REST endpoint counts here; `test/tool-count-consistency.test.ts` enforces the hook and skill counts.

- 43 MCP tools (all visible by default, `AGENTMEMORY_TOOLS=core` for the 8 essentials)
- 103 REST endpoints
- 6 MCP resources, 3 MCP prompts
- 10 hooks, 17 skills
- 230+ registered functions
- 2,050+ tests

## Agent skills

### Issue tracker

Issues and specs live as GitHub issues on this fork (`possiblyneal/agentmemory-sqlite`), driven via the `gh` CLI. See `docs/agents/issue-tracker.md`.
Accepted-but-unscheduled work is filed as a GitHub issue straight away; there is no backlog file.

### Triage labels

The five canonical roles, each label string equal to its name. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context. `GLOSSARY.md` holds the glossary — use its terms in specs, issues, and commit messages. ADRs live in `docs/adrs/`; read any whose scope covers what you are touching before editing. See `docs/agents/domain.md`.

- [ADR 0001](./docs/adrs/0001-single-in-process-sqlite-engine.md) — this fork runs only the in-process SQLite Engine.
- [ADR 0002](./docs/adrs/0002-local-embedder-on-worker-thread.md) — the local embedder runs on a worker thread.
