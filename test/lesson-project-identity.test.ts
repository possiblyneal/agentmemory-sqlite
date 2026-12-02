import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { verifiedMoves } from "../eval/runner/lesson-project-identity.js";
import { KV } from "../src/state/schema.js";
import type { Lesson, Session } from "../src/types.js";

const hex = (origin: string) => createHash("sha1").update(origin).digest("hex").slice(0, 6);
const lesson = (id: string, project: string): Lesson => ({
  id, content: id, context: "", confidence: 0.5, reinforcements: 0, source: "manual", sourceIds: [], project,
  tags: [], createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", decayRate: 0.01,
});
const session = (project: string, cwd: string) => ({ id: `s-${project}`, project, cwd }) as Session;

describe("verifiedMoves", () => {
  let root: string;
  const origin = "https://example.com/owner/kb";
  beforeEach(() => {
    mkdirSync(resolve("tmp"), { recursive: true });
    root = mkdtempSync(join(resolve("tmp"), "identity-"));
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "remote", "add", "origin", `${origin}.git`]);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const sessions = (): Session[] => [session("kb", root), session(`kb-${hex(origin)}`, root)];

  it("moves a Lesson to the sibling whose suffix hashes the checkout's own origin", () => {
    const moves = verifiedMoves([lesson("a", "kb")], sessions(), { kb: "https://example.com/other/kb" });
    expect(moves).toMatchObject([{ from: "kb", to: `kb-${hex(origin)}`, lessonIds: ["a"] }]);
  });

  it("leaves the project alone when its origin is the one that claimed the bare name", () => {
    expect(verifiedMoves([lesson("a", "kb")], sessions(), { kb: origin })).toEqual([]);
  });

  it("requires evidence that another origin claimed the bare name", () => {
    expect(verifiedMoves([lesson("a", "kb")], sessions(), {})).toEqual([]);
  });

  it("leaves the project alone when an existing checkout has no origin", () => {
    const unverified = join(root, "unverified");
    execFileSync("git", ["init", "-q", unverified]);
    const allSessions = [...sessions(), session("kb", unverified)];
    expect(verifiedMoves([lesson("a", "kb")], allSessions, { kb: "x" })).toEqual([]);
  });

  it("does not guess when no sibling hashes to the origin", () => {
    const other = [session("kb", root), session("kb-abcdef", root)];
    expect(verifiedMoves([lesson("a", "kb")], other, { kb: "x" })).toEqual([]);
  });

  it("does not move a project whose Sessions have no live checkout", () => {
    const gone = [session("kb", join(root, "missing")), session(`kb-${hex(origin)}`, root)];
    expect(verifiedMoves([lesson("a", "kb")], gone, { kb: "x" })).toEqual([]);
  });

  it.each(["", "retain correspondence"])("recalls and preserves the input with context %j", (context) => {
    const store = join(root, "result.json");
    const names = join(root, "names.json");
    writeFileSync(names, JSON.stringify({ kb: "https://example.com/other/kb" }));
    const db = new DatabaseSync(store);
    db.exec("CREATE TABLE kv (scope TEXT, value TEXT)");
    const insert = db.prepare("INSERT INTO kv VALUES (?, ?)");
    for (const row of sessions()) insert.run(KV.sessions, JSON.stringify(row));
    const row = { ...lesson("lesson", "kb"), content: "retain correspondence", context };
    insert.run(KV.lessons, JSON.stringify(row));
    db.close();
    const original = readFileSync(store);

    const output = execFileSync(process.execPath, [
      "--import", "tsx", resolve("eval/runner/lesson-project-identity.ts"),
      "--store", store, "--names", names,
    ], { cwd: root, encoding: "utf8", timeout: 15_000 });

    const reportPath = output.match(/^Report: (.+)$/m)?.[1];
    expect(reportPath).toBeDefined();
    expect(JSON.parse(readFileSync(reportPath!, "utf8")).summary).toMatchObject({
      inTop10Before: 0,
      inTop10After: 1,
    });
    expect(readFileSync(store)).toEqual(original);
  }, 17_000);
});
