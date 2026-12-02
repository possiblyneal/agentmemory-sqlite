// mem::index-fill-missing - vector fill and repair pass for inproc mode
// (plan step 5). Compares what the content rows call for with what the
// `vectors` table holds and closes the gap in both directions:
//
//   - a job with no row, or with a `verified` row whose `input_hash` differs
//     from the current text, is embedded and committed through the same
//     revalidating store method every live completion uses;
//   - a row whose id no current job claims is pruned, inside a transaction
//     that re-reads the content row at that moment, so an interleaved save
//     between enumeration and apply is respected.
//
// `legacy` rows (imported from the iii shards, no input text to hash) count
// as complete until their content is rewritten, which the store flips to
// `verified` with an empty hash in the rewrite's own transaction.
//
// Single-flight: a second invocation while one runs returns immediately with
// `skipped: true`.
import type { ISdk } from "../engine/types.js";
import type { SqliteState } from "../engine/inproc/state.js";
import type { SqliteVectorStore } from "../engine/inproc/vectors.js";
import type { VectorIndex } from "../state/vector-index.js";
import { parentIdOf } from "../state/vector-index.js";
import { KV } from "../state/schema.js";
import {
  vectorMatchesText,
  enumerateIndexCorpus,
  memoryEmbedJobs,
  observationEmbedJobs,
  type EmbedJob,
} from "../state/index-corpus.js";
import type { CompressedObservation, Memory } from "../types.js";
import { getEmbeddingProvider, vectorIndexAddBatchGuarded } from "./search.js";
import { logger } from "../logger.js";

export type FillReport = {
  skipped: boolean;
  expected: number;
  present: number;
  missing: number;
  embedded: number;
  failed: number;
  pruned: number;
  aborted: boolean;
  durationMs: number;
};

const BATCH = 32;
const SCAN_PAGE = 512;
const YIELD_INTERVAL_MS = 10;
// Whole-batch failures in a row before the pass gives up for this run. A
// provider outage would otherwise produce one warning per batch across the
// entire backlog; the next hourly run picks up where this one stopped.
const MAX_CONSECUTIVE_BATCH_FAILURES = 3;

export const VECTOR_SPACE_KEY = "embedding:vectorSpace";

// Vectors from another model or pooling can share the active dimension yet
// still be incomparable, so a change of vector space drops them too. A store
// with no recorded space predates the record and is treated as changed.
export function dropMismatchedVectors(
  index: VectorIndex,
  activeDim: number,
  recordedSpace: string | null,
  activeSpace: string,
): number {
  const spaceChanged = recordedSpace !== activeSpace && index.size > 0;
  const dimsChanged = activeDim > 0 && index.validateDimensions(activeDim).mismatches.length > 0;
  if (!spaceChanged && !dimsChanged) return 0;
  const dropped = index.size;
  index.clear();
  return dropped;
}

// Whether any content row calls for the vector `vectorId` RIGHT NOW. Both
// kinds are checked: a memory and an observation may share a parent id, and a
// memory may carry a real session id, so neither lookup can exclude the
// other. `sessionId` is the vector row's current session id.
export function claimedNow(state: SqliteState, sessionId: string, vectorId: string): boolean {
  const parent = parentIdOf(vectorId);
  try {
    const jobs: EmbedJob[] = [
      ...memoryEmbedJobs(state.get(KV.memories, parent) as Memory | null),
      ...observationEmbedJobs(state.get(KV.observations(sessionId), parent) as CompressedObservation | null),
    ];
    return jobs.some((j) => j.id === vectorId);
  } catch {
    // A row we cannot evaluate is not a row we may prune.
    return true;
  }
}

export function createIndexFill(
  state: SqliteState,
  vectors: SqliteVectorStore,
  index: VectorIndex,
): { run: () => Promise<FillReport> } {
  let running: Promise<FillReport> | null = null;

  async function pass(): Promise<FillReport> {
    const t0 = performance.now();
    const report: FillReport = {
      skipped: false,
      expected: 0,
      present: 0,
      missing: 0,
      embedded: 0,
      failed: 0,
      pruned: 0,
      aborted: false,
      durationMs: 0,
    };

    const rows = new Map<string, { sessionId: string; inputHash: string; hashState: string }>();
    const firstPage = state.db.prepare("SELECT seq, id, session_id, input_hash, hash_state FROM vectors ORDER BY seq LIMIT ?");
    const nextPage = state.db.prepare("SELECT seq, id, session_id, input_hash, hash_state FROM vectors WHERE seq > ? ORDER BY seq LIMIT ?");
    type VectorRow = { seq: number; id: string; session_id: string; input_hash: string; hash_state: string };
    let page = firstPage.all(SCAN_PAGE) as VectorRow[];
    while (page.length) {
      for (const r of page) {
        rows.set(r.id, { sessionId: r.session_id, inputHash: r.input_hash, hashState: r.hash_state });
      }
      if (page.length < SCAN_PAGE) break;
      const cursor = page[page.length - 1].seq;
      await new Promise<void>((resolve) => setImmediate(resolve));
      page = nextPage.all(cursor, SCAN_PAGE) as VectorRow[];
    }

    const expectedIds = new Set<string>();
    const missing: EmbedJob[] = [];
    let lastYield = performance.now();
    let n = 0;
    for (const item of enumerateIndexCorpus(state.db)) {
      for (const job of item.jobs) {
        report.expected++;
        expectedIds.add(job.id);
        const row = rows.get(job.id);
        if (row && vectorMatchesText(row, job.text)) {
          report.present++;
        } else {
          missing.push(job);
        }
      }
      if (++n % 256 === 0 && performance.now() - lastYield >= YIELD_INTERVAL_MS) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        lastYield = performance.now();
      }
    }
    report.missing = missing.length;

    if (missing.length > 0 && getEmbeddingProvider()) {
      let consecutiveFailures = 0;
      for (let i = 0; i < missing.length; i += BATCH) {
        const batch = missing.slice(i, i + BATCH).map((job) => ({
          id: job.id,
          sessionId: job.sessionId,
          text: job.text,
          context: { kind: job.kind, logId: job.id },
        }));
        const { ok, fail, rejected } = await vectorIndexAddBatchGuarded(batch);
        report.embedded += ok;
        report.failed += fail + rejected;
        // Only a whole batch lost on the provider side counts towards the
        // abort; rejected completions say nothing about the provider.
        consecutiveFailures = ok === 0 && fail === batch.length ? consecutiveFailures + 1 : 0;
        if (consecutiveFailures >= MAX_CONSECUTIVE_BATCH_FAILURES) {
          report.aborted = true;
          report.failed += missing.length - i - batch.length;
          break;
        }
      }
    } else if (missing.length > 0) {
      report.failed = missing.length;
    }

    // Prune rows nothing claims. It runs after embedding, so a row being
    // replaced (a Memory's bare-id vector by its chunks) stays searchable until
    // its replacement exists, and a pass that embedded nothing prunes nothing.
    // Each delete re-reads the vector row (its session id may have moved with
    // a rewrite) and the content behind it inside its own transaction: a save
    // that raced the enumeration wins. Exact removal only - a stale
    // bare-parent row must not cascade into the memory's current chunk rows.
    const embedderDown = report.aborted || (missing.length > 0 && report.embedded === 0);
    if (!embedderDown) {
      const liveRow = state.db.prepare("SELECT session_id FROM vectors WHERE id = ?");
      n = 0;
      lastYield = performance.now();
      for (const id of rows.keys()) {
        if (!expectedIds.has(id)) {
          const removed = state.transaction(() => {
            const live = liveRow.get(id) as { session_id: string } | undefined;
            if (!live || claimedNow(state, live.session_id, id)) return false;
            index.remove(id, true);
            return true;
          });
          if (removed) report.pruned++;
        }
        if (++n % 256 === 0 && performance.now() - lastYield >= YIELD_INTERVAL_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          lastYield = performance.now();
        }
      }
    }

    report.durationMs = Math.round(performance.now() - t0);
    // A pass that lost rows is a warning, so it still surfaces at AGENTMEMORY_LOG_LEVEL=warn.
    const level = report.failed > 0 || report.aborted ? "warn" : "info";
    logger[level]("index-fill-missing finished", { ...report, rows: vectors.count() });
    return report;
  }

  return {
    run: () => {
      if (running) {
        return Promise.resolve({
          skipped: true,
          expected: 0,
          present: 0,
          missing: 0,
          embedded: 0,
          failed: 0,
          pruned: 0,
          aborted: false,
          durationMs: 0,
        });
      }
      running = pass().finally(() => {
        running = null;
      });
      return running;
    },
  };
}

export function registerIndexFillFunction(
  sdk: ISdk,
  fill: { run: () => Promise<FillReport> },
): void {
  sdk.registerFunction("mem::index-fill-missing", async () => fill.run());
}
