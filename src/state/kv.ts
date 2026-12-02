import type { ISdk } from '../engine/types.js'
import type { NewestMatchingOpts } from '../engine/inproc/state.js'

export const SET_MANY_CHUNK = 100
const DELETE_MANY_CHUNK = 500
const TIMESTAMP_PAGE = 2000

const GRAPH_SCOPE_PREFIX = 'mem:graph:'
let graphWriteCount = 0

// Bumps on every write to a graph scope through any StateKV, so a cached view
// of the graph can tell it is stale. The daemon is the only writer.
export function graphWriteGeneration(): number {
  return graphWriteCount
}

export function noteGraphWrite(scope: string): void {
  if (scope.startsWith(GRAPH_SCOPE_PREFIX)) graphWriteCount++
}

// Counted when the write settles, so a view built while it was in flight is
// stamped with an older generation and rebuilt.
async function trackWrite<T>(scope: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write()
  } finally {
    noteGraphWrite(scope)
  }
}

export class StateKV {
  constructor(private sdk: ISdk) {}

  async get<T = unknown>(scope: string, key: string): Promise<T | null> {
    return this.sdk.trigger<{ scope: string; key: string }, T | null>({
      function_id: 'state::get',
      payload: { scope, key },
    })
  }

  async set<T = unknown>(scope: string, key: string, value: T): Promise<T> {
    return trackWrite(scope, () =>
      this.sdk.trigger<{ scope: string; key: string; value: T }, T>({
        function_id: 'state::set',
        payload: { scope, key, value },
      }),
    )
  }

  async replaceIfEqual<T>(scope: string, key: string, expected: T, value: T): Promise<boolean> {
    return trackWrite(scope, () => this.sdk.trigger<{ scope: string; key: string; expected: T; value: T }, boolean>({
      function_id: 'state::replace-if-equal',
      payload: { scope, key, expected, value },
    }))
  }

  async update<T = unknown>(
    scope: string,
    key: string,
    ops: Array<{ type: string; path: string; value?: unknown }>,
  ): Promise<T> {
    return trackWrite(scope, () =>
      this.sdk.trigger<
        { scope: string; key: string; ops: Array<{ type: string; path: string; value?: unknown }> },
        T
      >({
        function_id: 'state::update',
        payload: { scope, key, ops },
      }),
    )
  }

  async delete(scope: string, key: string): Promise<void> {
    return trackWrite(scope, () =>
      this.sdk.trigger<{ scope: string; key: string }, void>({
        function_id: 'state::delete',
        payload: { scope, key },
      }),
    )
  }

  // Bounded batches. Each chunk is one `state::set-many` call - one
  // transaction, one fsync - and the await between chunks lets the event loop
  // turn; a `state::set` per row was 45k fsyncs back to back (day-0 soak
  // finding).
  async setMany<T = unknown>(scope: string, entries: Array<{ key: string; value: T }>): Promise<number> {
    return trackWrite(scope, async () => {
      for (let i = 0; i < entries.length; i += SET_MANY_CHUNK) {
        await this.sdk.trigger<{ scope: string; entries: Array<{ key: string; value: T }> }, number>({
          function_id: 'state::set-many',
          payload: { scope, entries: entries.slice(i, i + SET_MANY_CHUNK) },
        })
      }
      return entries.length
    })
  }

  // Bounded batches like setMany. Writes only rows whose stored updatedAt is
  // still the `updatedAt` the caller read, and returns the keys it wrote.
  async setManyIfUnchanged<T = unknown>(
    scope: string,
    entries: Array<{ key: string; value: T; updatedAt: string }>,
  ): Promise<string[]> {
    return trackWrite(scope, async () => {
      const written: string[] = []
      for (let i = 0; i < entries.length; i += SET_MANY_CHUNK) {
        written.push(
          ...(await this.sdk.trigger<
            { scope: string; entries: Array<{ key: string; value: T; updatedAt: string }> },
            string[]
          >({
            function_id: 'state::set-many-if-unchanged',
            payload: { scope, entries: entries.slice(i, i + SET_MANY_CHUNK) },
          })),
        )
      }
      return written
    })
  }

  // Bounded batches like setMany. Deletes only rows whose updatedAt is still
  // the one the caller read, and returns the keys it deleted.
  async deleteManyIfUnchanged(
    scope: string,
    entries: Array<{ key: string; updatedAt: string }>,
  ): Promise<string[]> {
    return trackWrite(scope, async () => {
      const deleted: string[] = []
      for (let i = 0; i < entries.length; i += SET_MANY_CHUNK) {
        deleted.push(
          ...(await this.sdk.trigger<
            { scope: string; entries: Array<{ key: string; updatedAt: string }> },
            string[]
          >({
            function_id: 'state::delete-many-if-unchanged',
            payload: { scope, entries: entries.slice(i, i + SET_MANY_CHUNK) },
          })),
        )
      }
      return deleted
    })
  }

  // Bounded batches like setMany. Deletes the keys unconditionally and returns
  // how many rows it removed.
  async deleteMany(scope: string, keys: string[]): Promise<number> {
    return trackWrite(scope, async () => {
      let removed = 0
      for (let i = 0; i < keys.length; i += DELETE_MANY_CHUNK) {
        removed += await this.sdk.trigger<{ scope: string; keys: string[] }, number>({
          function_id: 'state::delete-many',
          payload: { scope, keys: keys.slice(i, i + DELETE_MANY_CHUNK) },
        })
      }
      return removed
    })
  }

  // Every row's key and $.timestamp without its value, read in pages of
  // TIMESTAMP_PAGE so no single call scans the whole scope.
  async listTimestamps(scope: string): Promise<Array<{ key: string; timestamp: string | null }>> {
    const rows: Array<{ key: string; timestamp: string | null }> = []
    let afterSeq = 0
    for (;;) {
      const page = await this.sdk.trigger<
        { scope: string; afterSeq: number; limit: number },
        Array<{ seq: number; key: string; timestamp: string | null }>
      >({
        function_id: 'state::list-timestamps',
        payload: { scope, afterSeq, limit: TIMESTAMP_PAGE },
      })
      for (const { key, timestamp } of page) rows.push({ key, timestamp })
      if (page.length < TIMESTAMP_PAGE) return rows
      afterSeq = page[page.length - 1].seq
    }
  }

  // Changes whenever a row of the scope is written or deleted, by any path,
  // so a cached view of the scope can tell it is stale.
  async writeGeneration(scope: string): Promise<number> {
    return this.sdk.trigger<{ scope: string }, number>({
      function_id: 'state::write-generation',
      payload: { scope },
    })
  }

  async list<T = unknown>(scope: string): Promise<T[]> {
    return this.sdk.trigger<{ scope: string }, T[]>({
      function_id: 'state::list',
      payload: { scope },
    })
  }

  async listPage<T = unknown>(
    scope: string,
    after: string | undefined,
    limit: number,
  ): Promise<Array<{ key: string; value: T }>> {
    return this.sdk.trigger<
      { scope: string; after: string | undefined; limit: number },
      Array<{ key: string; value: T }>
    >({
      function_id: 'state::list-page',
      payload: { scope, after, limit },
    })
  }

  async listInsertionPage<T = unknown>(
    scope: string,
    after: number,
    through: number | undefined,
    limit: number,
  ): Promise<{ through: number; rows: Array<{ seq: number; value: T }> }> {
    return this.sdk.trigger({
      function_id: 'state::list-insertion-page',
      payload: { scope, after, through, limit },
    })
  }

  async listNewest<T = unknown>(
    scope: string,
    opts: { limit: number; operation?: string; from?: string; to?: string },
  ): Promise<T[]> {
    return this.sdk.trigger<{ scope: string; opts: typeof opts }, T[]>({
      function_id: 'state::list-newest',
      payload: { scope, opts },
    })
  }

  async count(scope: string): Promise<number> {
    return this.sdk.trigger<{ scope: string }, number>({
      function_id: 'state::count',
      payload: { scope },
    })
  }

  async bytes(scope: string): Promise<number> {
    return this.sdk.trigger<{ scope: string }, number>({
      function_id: 'state::bytes',
      payload: { scope },
    })
  }

  async existingKeys(prefix: string, keys: string[]): Promise<string[]> {
    if (keys.length === 0) return []
    return this.sdk.trigger<{ prefix: string; keys: string[] }, string[]>({
      function_id: 'state::existing-keys',
      payload: { prefix, keys },
    })
  }

  async listScopes(prefix: string): Promise<string[]> {
    return this.sdk.trigger<{ prefix: string }, string[]>({
      function_id: 'state::list-scopes',
      payload: { prefix },
    })
  }

  async scopesWithKey(prefix: string, key: string): Promise<string[]> {
    return this.sdk.trigger<{ prefix: string; key: string }, string[]>({
      function_id: 'state::scopes-with-key',
      payload: { prefix, key },
    })
  }

  async listNewestMatching<T = unknown>(
    scope: string,
    opts: NewestMatchingOpts,
  ): Promise<T[]> {
    return this.sdk.trigger<{ scope: string; opts: typeof opts }, T[]>({
      function_id: 'state::list-newest-matching',
      payload: { scope, opts },
    })
  }
}
