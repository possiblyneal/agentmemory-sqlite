// SQLite-backed replacement for the iii engine's five `state::*` functions.
//
// Semantics are copied from iii 0.11.2 (`engine/src/builtins/kv.rs` +
// `engine/src/workers/state/state.rs`), not from the SDK's type declarations,
// because the daemon depends on engine behaviour the types do not describe:
//
//   - a `set` on an existing key keeps that key's insertion position
//     (`IndexMap::insert`), which `remember.ts` supersession and BM25 tie
//     order both read as "insertion order";
//   - `delete` preserves the order of the remaining keys (`shift_remove`);
//   - `update` on a missing key auto-creates it as `{}` and never errors;
//   - an `UpdateOp` `path` is a FLAT top-level key, never a dotted path
//     (`map.insert(path.0, value)`), and an empty path replaces the value;
//   - state triggers fire after the write with
//     `{type, event_type, scope, key, old_value, new_value}`.
//
// `seq` is the rowid, so it is monotonic across inserts and untouched by an
// in-place update; `ORDER BY seq` reproduces the engine's insertion order.
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

export type NewestMatchingOpts = {
  equals: Record<string, string>;
  excludeKey?: string;
  newestBy: string;
  limit: number;
};

export type StateEventType =
  | "state:created"
  | "state:updated"
  | "state:deleted";

export type StateEvent = {
  type: "state";
  event_type: StateEventType;
  scope: string;
  key: string;
  old_value: unknown;
  new_value: unknown;
};

export type UpdateOp = {
  type: string;
  path?: string;
  value?: unknown;
  by?: number;
};

// The op names iii accepts. Anything else fails deserialization inside the
// engine and surfaces as an UPDATE_ERROR, so reject loudly rather than
// silently dropping a write shape production never had.
const KNOWN_OPS = new Set(["set", "merge", "increment", "decrement", "remove"]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  seq        INTEGER PRIMARY KEY,
  scope      TEXT    NOT NULL,
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(scope, key)
);
CREATE INDEX IF NOT EXISTS kv_scope_seq ON kv(scope, seq);
`;

function encode(value: unknown): string {
  const json = JSON.stringify(value);
  // `undefined` has no JSON encoding; iii's Value has no undefined either, so
  // it would have arrived as null over the wire.
  return json === undefined ? "null" : json;
}

const EXISTING_KEYS_CHUNK = 1000;

function prefixUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// `obj[key] = v` walks the prototype chain: a key of `__proto__` reassigns the
// prototype instead of storing a property, and JSON.stringify then drops it —
// the write is silently lost. iii's serde_json map stores it as an ordinary
// key, so define it as an own property.
function setKey(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function applyOps(current: unknown, ops: UpdateOp[]): unknown {
  let value = current;
  for (const op of ops) {
    if (!op || typeof op.type !== "string" || !KNOWN_OPS.has(op.type)) {
      throw new Error(
        `state::update: unsupported op ${JSON.stringify(op?.type ?? op)}`,
      );
    }
    const path = op.path ?? "";
    switch (op.type) {
      case "set":
        if (path === "") {
          if (op.value !== undefined) value = op.value;
        } else if (isPlainObject(value)) {
          setKey(value, path, op.value === undefined ? null : op.value);
        }
        break;
      case "merge":
        // iii supports root-level merge only; a pathful merge is a no-op there.
        if (path === "" && isPlainObject(value) && isPlainObject(op.value)) {
          for (const k of Object.keys(op.value)) setKey(value, k, op.value[k]);
        }
        break;
      case "increment":
      case "decrement": {
        if (!isPlainObject(value)) break;
        const by = typeof op.by === "number" ? op.by : 0;
        const existing = Object.hasOwn(value, path) ? value[path] : undefined;
        if (typeof existing === "number" && Number.isInteger(existing)) {
          setKey(value, path, op.type === "increment" ? existing + by : existing - by);
        } else if (existing === undefined) {
          setKey(value, path, op.type === "increment" ? by : -by);
        } else {
          // iii replaces a non-integer with `by` on increment, 0 on decrement.
          setKey(value, path, op.type === "increment" ? by : 0);
        }
        break;
      }
      case "remove":
        if (isPlainObject(value)) Reflect.deleteProperty(value, path);
        break;
    }
  }
  return value;
}

export class SqliteState {
  readonly db: DatabaseSync;
  readonly databasePath: string;
  private listener: ((event: StateEvent) => void) | null = null;
  // Scopes with a registered `type:"state"` trigger. Everything else skips the
  // emit entirely, so the payload clone below costs nothing on the hot write
  // paths (memories, observations) that nobody subscribes to.
  private watched = new Set<string>();
  private watchAll = false;
  // Work deferred until the outermost COMMIT succeeds: state-trigger
  // deliveries (iii fires them after the write lands; emitting mid-transaction
  // would let a subscriber act on a row a later ROLLBACK erases) and the
  // in-memory vector-index updates that must never run ahead of their rows.
  // Callbacks registered by the open transaction; moved to `committed` on
  // COMMIT, dropped on ROLLBACK.
  private pending: Array<() => void> = [];
  // Committed callbacks awaiting delivery, drained FIFO and never re-entered:
  // a callback that opens its own transaction queues behind the work already
  // committed ahead of it, so map state follows commit order.
  private committed: Array<() => void> = [];
  private draining = false;
  // Runs inside the writing transaction on every set/update, before COMMIT.
  // The vector store uses it to invalidate imported (`legacy`) rows whose
  // content was just rewritten, in the same transaction as the rewrite.
  private writeHook: ((scope: string, key: string) => void) | null = null;
  // Rows written or deleted per scope since this store opened, so a reader's
  // in-memory view of a scope can tell it is stale.
  private writeCounts = new Map<string, number>();

  constructor(path: string) {
    this.databasePath = path === ":memory:" ? path : resolve(path);
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    // WAL + NORMAL: a crash or power loss cannot corrupt the store, and a
    // process crash loses nothing. Only the last commits before an OS crash
    // or power loss can be lost. FULL fsynced every COMMIT.
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  onEvent(listener: (event: StateEvent) => void): void {
    this.listener = listener;
  }

  onWrite(hook: (scope: string, key: string) => void): void {
    this.writeHook = hook;
  }

  writeGeneration(scope: string): number {
    return this.writeCounts.get(scope) ?? 0;
  }

  noteWrite(scope: string): void {
    this.writeCounts.set(scope, this.writeGeneration(scope) + 1);
  }

  // Called by the shim for each `type:"state"` trigger. A trigger without a
  // scope in its config watches every scope, as iii's scope filter does.
  watchScope(scope?: string): void {
    if (scope === undefined) this.watchAll = true;
    else this.watched.add(scope);
  }

  private emit(event: StateEvent): void {
    if (!this.listener) return;
    if (!this.watchAll && !this.watched.has(event.scope)) return;
    // set/update/delete already decode `old_value`/`new_value` from the stored
    // rows, so they never alias the caller's input — but they DO hand the same
    // objects back as the call's return value. Snapshot once more here so the
    // trigger payload is nobody else's object in either direction. Only
    // watched scopes reach this line, so the cost stays off the hot paths.
    const detached: StateEvent = {
      ...event,
      old_value: JSON.parse(encode(event.old_value)),
      new_value: JSON.parse(encode(event.new_value)),
    };
    this.afterCommit(() => this.deliver(detached));
  }

  // Runs `fn` once the enclosing transaction has committed, or immediately
  // when none is open. Discarded on ROLLBACK.
  afterCommit(fn: () => void): void {
    if (this.db.isTransaction) {
      this.pending.push(fn);
    } else {
      // Through the queue even with no transaction open: a callback that runs
      // while an earlier commit is still draining must land behind it.
      this.committed.push(fn);
      this.drain();
    }
  }

  private deliver(event: StateEvent): void {
    try {
      this.listener?.(event);
    } catch {
      // A trigger must never fail the write that produced it; iii spawns the
      // trigger fan-out on a separate task for the same reason.
    }
  }

  // Runs `fn` inside a transaction. Nested calls join the outer one so the
  // vector write paths can compose with these without a second BEGIN (SQLite
  // has no nested transactions).
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    let out: T;
    try {
      out = fn();
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {}
      this.pending.length = 0;
      throw err;
    }
    this.committed.push(...this.pending);
    this.pending = [];
    this.drain();
    return out;
  }

  private drain(): void {
    if (this.draining) return;
    this.draining = true;
    try {
      for (let fn = this.committed.shift(); fn; fn = this.committed.shift()) {
        try {
          fn();
        } catch {
          // Deferred work must never fail the write that already committed.
        }
      }
    } finally {
      this.draining = false;
    }
  }

  // iii distinguishes a missing key (`None`) from a stored JSON null, and that
  // distinction decides `state:created` vs `state:updated` and whether a
  // delete fires a trigger at all. Keep it internally; `get()` flattens both
  // to null the way `state::get` does over the wire.
  private read(scope: string, key: string): { found: boolean; value: unknown } {
    const row = this.db
      .prepare("SELECT value FROM kv WHERE scope = ? AND key = ?")
      .get(scope, key) as { value?: string } | undefined;
    if (row === undefined) return { found: false, value: null };
    return { found: true, value: JSON.parse(row.value as string) };
  }

  get(scope: string, key: string): unknown {
    return this.read(scope, key).value;
  }

  list(scope: string): unknown[] {
    const rows = this.db
      .prepare("SELECT value FROM kv WHERE scope = ? ORDER BY seq")
      .all(scope) as Array<{ value: string }>;
    return rows.map((r) => JSON.parse(r.value));
  }

  listInsertionPage(scope: string, after: number, through: number | undefined, limit: number): {
    through: number; rows: Array<{ seq: number; value: unknown }>;
  } {
    const end = through ?? (this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM kv WHERE scope = ?")
      .get(scope) as { seq: number }).seq;
    const rows = this.db.prepare(
      "SELECT seq, value FROM kv WHERE scope = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
    ).all(scope, after, end, limit) as Array<{ seq: number; value: string }>;
    return { through: end, rows: rows.map((row) => ({ seq: row.seq, value: JSON.parse(row.value) })) };
  }

  listPage(scope: string, after: string | undefined, limit: number): Array<{ key: string; value: unknown }> {
    const rows = (after === undefined
      ? this.db.prepare("SELECT CAST(key AS BLOB) AS key, value FROM kv WHERE scope = ? ORDER BY kv.key LIMIT ?")
        .all(scope, limit)
      : this.db.prepare("SELECT CAST(key AS BLOB) AS key, value FROM kv WHERE scope = ? AND key > ? ORDER BY kv.key LIMIT ?")
        .all(scope, after, limit)) as Array<{ key: Uint8Array; value: string }>;
    return rows.map((r) => ({ key: Buffer.from(r.key).toString("utf8"), value: JSON.parse(r.value) }));
  }

  listNewest(
    scope: string,
    opts: { limit: number; operation?: string; from?: string; to?: string },
  ): unknown[] {
    const where = ["scope = ?"];
    const args: Array<string | number> = [scope];
    if (opts.operation !== undefined) {
      where.push("json_extract(value, '$.operation') = ?");
      args.push(opts.operation);
    }
    if (opts.from !== undefined) {
      where.push("json_extract(value, '$.timestamp') >= ?");
      args.push(opts.from);
    }
    if (opts.to !== undefined) {
      where.push("json_extract(value, '$.timestamp') <= ?");
      args.push(opts.to);
    }
    const rows = this.db
      .prepare(
        `SELECT value FROM kv WHERE ${where.join(" AND ")} ORDER BY json_extract(value, '$.timestamp') DESC, seq LIMIT ?`,
      )
      .all(...args, opts.limit) as Array<{ value: string }>;
    return rows.map((r) => JSON.parse(r.value));
  }

  count(scope: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE scope = ?").get(scope) as { n: number };
    return row.n;
  }

  bytes(scope: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) AS n FROM kv WHERE scope = ?")
      .get(scope) as { n: number };
    return row.n;
  }

  // A half-open range over the (scope, seq) index, so the prefix needs no
  // LIKE escaping.
  listScopes(prefix: string): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT scope FROM kv WHERE scope >= ? AND scope < ?")
      .all(prefix, prefixUpperBound(prefix)) as Array<{ scope: string }>;
    return rows.map((r) => r.scope);
  }

  // Which of `keys` are stored in any scope under the prefix — an id's
  // existence when its scope is unknown, such as an Observation's Session.
  // Each chunk is one range scan of the covering (scope, key) index.
  existingKeys(prefix: string, keys: string[]): string[] {
    const hi = prefixUpperBound(prefix);
    const found = new Set<string>();
    for (let i = 0; i < keys.length; i += EXISTING_KEYS_CHUNK) {
      const chunk = keys.slice(i, i + EXISTING_KEYS_CHUNK);
      const rows = this.db
        .prepare(
          `SELECT key FROM kv WHERE scope >= ? AND scope < ? AND key IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(prefix, hi, ...chunk) as Array<{ key: string }>;
      for (const r of rows) found.add(r.key);
    }
    return [...found];
  }

  // The scopes under the prefix that hold `key` - an id's Session when only
  // the id is known. One range scan of the (scope, key) index.
  scopesWithKey(prefix: string, key: string): string[] {
    const rows = this.db
      .prepare("SELECT scope FROM kv WHERE scope >= ? AND scope < ? AND key = ?")
      .all(prefix, prefixUpperBound(prefix), key) as Array<{ scope: string }>;
    return rows.map((r) => r.scope);
  }

  // The `limit` rows of `scope` whose top-level fields equal `equals`, newest
  // by the string field `newestBy` first, ties in insertion order.
  listNewestMatching(
    scope: string,
    opts: NewestMatchingOpts,
  ): unknown[] {
    const field = (name: string): string => {
      if (!/^\w+$/.test(name)) throw new Error(`state::list-newest-matching: bad field ${JSON.stringify(name)}`);
      return `json_extract(value, '$.${name}')`;
    };
    const where = ["scope = ?"];
    const args: Array<string | number> = [scope];
    for (const [name, want] of Object.entries(opts.equals)) {
      where.push(`${field(name)} = ?`);
      args.push(want);
    }
    if (opts.excludeKey !== undefined) {
      where.push("key != ?");
      args.push(opts.excludeKey);
    }
    const rows = this.db
      .prepare(
        `SELECT value FROM kv WHERE ${where.join(" AND ")} ORDER BY ${field(opts.newestBy)} DESC, seq LIMIT ?`,
      )
      .all(...args, opts.limit) as Array<{ value: string }>;
    return rows.map((r) => JSON.parse(r.value));
  }

  // Raw upsert used by set/update. Keeps the existing row's `seq`. Returns the
  // stored encoding so callers can hand back exactly what landed in the row
  // instead of the caller's own object.
  private put(scope: string, key: string, value: unknown): string {
    const json = encode(value);
    this.db
      .prepare(
        `INSERT INTO kv (scope, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(scope, key, json, Date.now());
    this.noteWrite(scope);
    this.writeHook?.(scope, key);
    return json;
  }

  set(scope: string, key: string, value: unknown): {
    old_value: unknown;
    new_value: unknown;
  } {
    const { found, old_value, new_value } = this.transaction(() => {
      const prev = this.read(scope, key);
      const json = this.put(scope, key, value);
      // Decode what was stored: iii answers with the serde_json Value it
      // persisted, so neither the return nor the trigger payload can alias
      // (and later be mutated through) the caller's object.
      return {
        found: prev.found,
        old_value: prev.value,
        new_value: JSON.parse(json),
      };
    });
    this.emit({
      type: "state",
      event_type: found ? "state:updated" : "state:created",
      scope,
      key,
      old_value,
      new_value,
    });
    return { old_value, new_value };
  }

  // set() per row in one transaction, so a chunk costs one fsync instead of
  // one per row (a decay run was 45k of them - day-0 soak finding). The inner
  // set() calls join this transaction, and their events go out through
  // afterCommit, so each row still fires its created/updated event after the
  // COMMIT and none fire on a rollback. Nothing here awaits, so BEGIN is never
  // held across a turn of the event loop; the caller bounds the chunk
  // (StateKV.setMany, 100 rows).
  setMany(scope: string, entries: Array<{ key: string; value: unknown }>): number {
    return this.transaction(() => {
      for (const { key, value } of entries) this.set(scope, key, value);
      return entries.length;
    });
  }

  // delete() per row in one transaction, like setMany, but only where the
  // stored row's updatedAt still equals the one the caller read: a row
  // rewritten since then (reflect regenerating a decayed Insight mid-sweep) is
  // kept. Returns the keys actually deleted.
  deleteManyIfUnchanged(
    scope: string,
    entries: Array<{ key: string; updatedAt: string }>,
  ): string[] {
    return this.transaction(() => {
      const deleted: string[] = [];
      for (const { key, updatedAt } of entries) {
        const prev = this.read(scope, key);
        if ((prev.value as { updatedAt?: unknown } | null)?.updatedAt !== updatedAt) continue;
        this.delete(scope, key);
        deleted.push(key);
      }
      return deleted;
    });
  }

  // One page of (seq, key, $.timestamp) for the rows after `afterSeq`, in seq
  // order, without returning any row value to JS. The caller pages with the
  // last seq so no single call scans the whole scope.
  listTimestamps(
    scope: string,
    afterSeq: number,
    limit: number,
  ): Array<{ seq: number; key: string; timestamp: string | null }> {
    return this.db
      .prepare(
        "SELECT seq, key, json_extract(value, '$.timestamp') AS timestamp FROM kv WHERE scope = ? AND seq > ? ORDER BY seq LIMIT ?",
      )
      .all(scope, afterSeq, limit) as Array<{ seq: number; key: string; timestamp: string | null }>;
  }

  // delete() per key in one transaction, without reading the old rows back and
  // without state events: it serves the audit log's retention, which nothing
  // subscribes to. The caller bounds the chunk (StateKV.deleteMany, 500 keys).
  deleteMany(scope: string, keys: string[]): number {
    return this.transaction(() => {
      const del = this.db.prepare("DELETE FROM kv WHERE scope = ? AND key = ?");
      let removed = 0;
      for (const key of keys) removed += Number(del.run(scope, key).changes);
      this.noteWrite(scope);
      return removed;
    });
  }

  // set() per row in one transaction, but only where the stored row's updatedAt
  // still equals the one the caller read (`updatedAt` on the entry; `value`
  // carries its own new one): a row rewritten since then (an Insight
  // reinforced mid-decay-sweep) is kept. Returns the keys actually written.
  setManyIfUnchanged(
    scope: string,
    entries: Array<{ key: string; value: unknown; updatedAt: string }>,
  ): string[] {
    return this.transaction(() => {
      const written: string[] = [];
      for (const { key, value, updatedAt } of entries) {
        const prev = this.read(scope, key);
        if ((prev.value as { updatedAt?: unknown } | null)?.updatedAt !== updatedAt) continue;
        this.set(scope, key, value);
        written.push(key);
      }
      return written;
    });
  }

  replaceIfEqual(scope: string, key: string, expected: unknown, value: unknown): boolean {
    return this.transaction(() => {
      const current = this.read(scope, key);
      if (!current.found || !isDeepStrictEqual(current.value, expected)) return false;
      this.set(scope, key, value);
      return true;
    });
  }

  update(scope: string, key: string, ops: UpdateOp[]): {
    old_value: unknown;
    new_value: unknown;
  } {
    const result = this.transaction(() => {
      const prev = this.read(scope, key);
      // iii auto-creates a missing key as an empty object, appended at the end.
      const base = prev.found ? structuredClone(prev.value) : {};
      const json = this.put(scope, key, applyOps(base, ops));
      return {
        found: prev.found,
        old_value: prev.value,
        new_value: JSON.parse(json),
      };
    });
    this.emit({
      type: "state",
      event_type: result.found ? "state:updated" : "state:created",
      scope,
      key,
      old_value: result.old_value,
      new_value: result.new_value,
    });
    return { old_value: result.old_value, new_value: result.new_value };
  }

  delete(scope: string, key: string): unknown {
    const { found, old_value } = this.transaction(() => {
      const prev = this.read(scope, key);
      this.db
        .prepare("DELETE FROM kv WHERE scope = ? AND key = ?")
        .run(scope, key);
      this.noteWrite(scope);
      return { found: prev.found, old_value: prev.value };
    });
    // iii only fires the trigger when a row was actually removed.
    if (found) {
      this.emit({
        type: "state",
        event_type: "state:deleted",
        scope,
        key,
        old_value,
        new_value: null,
      });
    }
    return old_value;
  }

  close(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {}
    this.db.close();
  }
}

// The store is synchronous and an `async` wrapper settles in a microtask, so
// a loop of awaited state calls never lets the event loop turn: 45k decay
// writes held every request for 95 s (day-0 soak finding). After each call,
// once ~20 ms of wall time has passed since the last yield, park on
// setImmediate so queued I/O gets a turn. The store call itself still runs
// before the first await, which is what sdk.ts relies on for payload
// isolation.
const BUSY_BUDGET_MS = 20;
let lastYield = performance.now();
async function cooperate<T>(result: T): Promise<T> {
  if (performance.now() - lastYield >= BUSY_BUDGET_MS) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    lastYield = performance.now();
  }
  return result;
}

// The function handlers, in the exact shapes `src/state/kv.ts` sends and the
// engine returns (`state::set-many`, `state::set-many-if-unchanged` and `state::delete-many-if-unchanged`,
// `state::list-timestamps`, `state::delete-many` and `state::write-generation` are inproc-only; kv.ts never sends them to iii). Registered on the shim by `sdk.ts`.
export function stateFunctions(
  store: SqliteState,
): Record<string, (payload: any) => Promise<unknown>> {
  return {
    "state::get": async (p) => cooperate(store.get(p.scope, p.key)),
    "state::set": async (p) => cooperate(store.set(p.scope, p.key, p.value)),
    "state::replace-if-equal": async (p) => cooperate(store.replaceIfEqual(p.scope, p.key, p.expected, p.value)),
    "state::update": async (p) => cooperate(store.update(p.scope, p.key, p.ops ?? [])),
    "state::delete": async (p) => cooperate(store.delete(p.scope, p.key)),
    "state::list": async (p) => cooperate(store.list(p.scope)),
    "state::list-page": async (p) => cooperate(store.listPage(p.scope, p.after, p.limit)),
    "state::list-insertion-page": async (p) => cooperate(store.listInsertionPage(p.scope, p.after, p.through, p.limit)),
    "state::count": async (p) => cooperate(store.count(p.scope)),
    "state::bytes": async (p) => cooperate(store.bytes(p.scope)),
    "state::list-newest": async (p) => cooperate(store.listNewest(p.scope, p.opts)),
    "state::list-scopes": async (p) => cooperate(store.listScopes(p.prefix)),
    "state::existing-keys": async (p) => cooperate(store.existingKeys(p.prefix, p.keys ?? [])),
    "state::scopes-with-key": async (p) => cooperate(store.scopesWithKey(p.prefix, p.key)),
    "state::list-newest-matching": async (p) =>
      cooperate(store.listNewestMatching(p.scope, p.opts)),
    "state::set-many": async (p) => cooperate(store.setMany(p.scope, p.entries ?? [])),
    "state::set-many-if-unchanged": async (p) =>
      cooperate(store.setManyIfUnchanged(p.scope, p.entries ?? [])),
    "state::delete-many-if-unchanged": async (p) =>
      cooperate(store.deleteManyIfUnchanged(p.scope, p.entries ?? [])),
    "state::list-timestamps": async (p) =>
      cooperate(store.listTimestamps(p.scope, p.afterSeq, p.limit)),
    "state::delete-many": async (p) => cooperate(store.deleteMany(p.scope, p.keys ?? [])),
    "state::write-generation": async (p) => store.writeGeneration(p.scope),
  };
}
