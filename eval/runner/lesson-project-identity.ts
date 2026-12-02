// #597: Lessons filed under a project name the repo no longer resolves to are unreachable
// from the repo's Sessions, since Lesson recall filters on the exact project string.
// Read-only over a copy of the store (`--store`), it finds Lessons whose project's Sessions
// run in a checkout whose live `origin` hashes to a suffixed sibling project, applies the
// move to an in-memory copy only, and compares Lesson recall before and after.
//
//   npx tsx eval/runner/lesson-project-identity.ts --store tmp/exp597/store.sqlite [--names ~/.agentmemory/project-names.json]
//
// Stdout reports aggregates and the path to the detailed report under tmp/.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerLessonsFunctions, resetLessonIndex } from "../../src/functions/lessons.js";
import { KV } from "../../src/state/schema.js";
import type { Lesson, Session } from "../../src/types.js";
import { writeJsonAtomic } from "./durable.js";

const LIMIT = 10;

function arg(name: string, fallback?: string): string {
  const at = process.argv.indexOf(name);
  const value = at === -1 ? fallback : process.argv[at + 1];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function readStore(path: string): { lessons: Lesson[]; sessions: Session[] } {
  const db = new DatabaseSync(path, { readOnly: true });
  const scope = <T>(name: string) =>
    db.prepare("SELECT value FROM kv WHERE scope = ?").all(name).map((row) => JSON.parse(String(row["value"])) as T);
  const store = { lessons: scope<Lesson>(KV.lessons), sessions: scope<Session>(KV.sessions) };
  db.close();
  return store;
}

function liveOrigin(cwd: string): string | undefined {
  try {
    return execFileSync("git", ["-C", cwd, "config", "--get", "remote.origin.url"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .replace(/\.git$/, "");
  } catch {
    return undefined;
  }
}

const suffixOf = (origin: string) => createHash("sha1").update(origin).digest("hex").slice(0, 6);

export interface Move { from: string; to: string; origin: string; checkouts: number; lessonIds: string[] }

// A project P moves to its sibling `<base>-<hex>` only when every Session of P whose cwd still
// exists sits in a checkout whose origin hashes to that hex and differs from the origin that
// claimed the bare name: the repo's own git config, independent of the stored project string.
export function verifiedMoves(lessons: Lesson[], sessions: Session[], claims: Record<string, string>): Move[] {
  const projects = new Set(sessions.map((s) => s.project).filter((p): p is string => !!p));
  const moves: Move[] = [];
  for (const from of new Set(lessons.filter((l) => !l.deleted && l.project).map((l) => l.project!))) {
    const siblings = [...projects].filter((p) => p.startsWith(`${from}-`) && /^[0-9a-f]{6}$/.test(p.slice(from.length + 1)));
    const cwds = new Set(sessions.filter((s) => s.project === from && s.cwd).map((s) => s.cwd));
    const origins = [...cwds].filter((cwd) => existsSync(cwd)).map(liveOrigin);
    const origin = origins[0];
    if (!origin || new Set(origins).size !== 1) continue;
    const to = siblings.find((p) => p.endsWith(`-${suffixOf(origin)}`));
    const claim = Object.hasOwn(claims, from) ? claims[from] : undefined;
    if (!to || typeof claim !== "string" || !claim || claim === origin) continue;
    moves.push({ from, to, origin, checkouts: origins.length, lessonIds: lessons.filter((l) => !l.deleted && l.project === from).map((l) => l.id) });
  }
  return moves;
}

function fakeKv(lessons: Lesson[]) {
  const rows = new Map<string, Lesson>(lessons.map((l) => [l.id, structuredClone(l)]));
  return {
    get: async <T>(scope: string, key: string) => (scope === KV.lessons ? ((rows.get(key) as T) ?? null) : null),
    set: async <T>(_scope: string, _key: string, value: T) => value,
    list: async <T>(scope: string) => (scope === KV.lessons ? ([...rows.values()] as T[]) : ([] as T[])),
    delete: async () => {},
  };
}

async function recallIds(lessons: Lesson[], query: string, project: string): Promise<string[]> {
  resetLessonIndex();
  const functions = new Map<string, (data: unknown) => Promise<unknown>>();
  const sdk = {
    registerFunction: (id: string, fn: (data: unknown) => Promise<unknown>) => void functions.set(id, fn),
    registerTrigger: () => {},
    trigger: async (input: { function_id: string; payload: unknown }) => functions.get(input.function_id)!(input.payload),
  };
  registerLessonsFunctions(sdk as never, fakeKv(lessons) as never);
  const result = (await functions.get("mem::lesson-recall")!({ query, project, limit: LIMIT })) as { lessons: Lesson[] };
  return result.lessons.map((l) => l.id);
}

async function main(): Promise<void> {
  const store = readStore(resolve(arg("--store")));
  const claims = JSON.parse(readFileSync(arg("--names", `${homedir()}/.agentmemory/project-names.json`), "utf8")) as Record<string, string>;
  const live = store.lessons.filter((l) => !l.deleted);
  const sessionProjects = new Set(store.sessions.map((s) => s.project).filter(Boolean));
  const moves = verifiedMoves(live, store.sessions, claims);
  const moved = new Map(moves.flatMap((m) => m.lessonIds.map((id) => [id, m.to] as const)));
  const noSession = live.filter((l) => l.project && !sessionProjects.has(l.project));
  console.log(`live Lessons ${live.length}; projects with Lessons ${new Set(live.map((l) => l.project ?? "(global)")).size}; Lessons whose project has no Session ${noSession.length}`);
  console.log(`verified identity moves ${moves.length}; Lessons moved ${moved.size}`);
  for (const m of moves) console.log(`  ${m.from} -> ${m.to} (${m.lessonIds.length} Lessons, origin hash ${suffixOf(m.origin)}, ${m.checkouts} live checkout(s))`);
  if (moves.length === 0) {
    console.log("No eligible mismatches remain.");
    return;
  }

  const treated = live.map((l) => (moved.has(l.id) ? { ...l, project: moved.get(l.id) } : l));
  const targets = new Set(moves.map((m) => m.to));
  const sources = new Set(moves.map((m) => m.from));
  const queries = live.filter((l) => moved.has(l.id)).map((l) => ({
    id: l.id,
    to: moved.get(l.id)!,
    query: l.context?.trim() || l.content,
  }));
  const otherProjects = [...new Set(live.map((l) => l.project).filter((p): p is string => !!p))].filter((p) => !targets.has(p));
  const controls = [...sessionProjects].filter((p): p is string => !!p && !targets.has(p) && [...sources].some((s) => p === s || p.startsWith(`${s}-`)));

  const rows = [];
  for (const q of queries) {
    const before = await recallIds(live, q.query, q.to);
    const after = await recallIds(treated, q.query, q.to);
    const sameName = {} as Record<string, { before: number; after: number }>;
    for (const p of controls) {
      sameName[p] = {
        before: (await recallIds(live, q.query, p)).filter((id) => moved.has(id)).length,
        after: (await recallIds(treated, q.query, p)).filter((id) => moved.has(id)).length,
      };
    }
    let leaks = 0;
    for (const p of otherProjects) if ((await recallIds(treated, q.query, p)).includes(q.id)) leaks++;
    rows.push({ id: q.id, rankBefore: before.indexOf(q.id) + 1 || null, rankAfter: after.indexOf(q.id) + 1 || null, sameName, leaks });
  }
  const reached = (key: "rankBefore" | "rankAfter") => rows.filter((r) => r[key] !== null).length;
  const sum = (f: (r: (typeof rows)[number]) => number) => rows.reduce((a, r) => a + f(r), 0);
  const chars = live.filter((l) => moved.has(l.id)).reduce((a, l) => a + l.content.length + (l.context?.length ?? 0), 0);
  const summary = {
    queries: rows.length,
    inTop10Before: reached("rankBefore"),
    inTop10After: reached("rankAfter"),
    rank1Before: rows.filter((r) => r.rankBefore === 1).length,
    rank1After: rows.filter((r) => r.rankAfter === 1).length,
    sameNameControls: controls,
    sameNameMovedHitsBefore: sum((r) => Object.values(r.sameName).reduce((a, c) => a + c.before, 0)),
    sameNameMovedHitsAfter: sum((r) => Object.values(r.sameName).reduce((a, c) => a + c.after, 0)),
    otherProjectsChecked: otherProjects.length,
    leaksIntoOtherProjects: sum((r) => r.leaks),
    movedContentAndContextChars: chars,
  };
  console.log(JSON.stringify(summary, null, 2));
  mkdirSync(resolve("tmp"), { recursive: true });
  const out = resolve(mkdtempSync(resolve("tmp/lesson-identity-")), "result.json");
  writeJsonAtomic(out, { moves, summary, rows });
  console.log(`Report: ${out}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
