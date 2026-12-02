import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStartupArchive, startupInputFingerprint } from "../eval/runner/startup-archive.js";
import type { ReplaySession } from "../eval/runner/replay-transcript.js";

const paths: string[] = [];

function fixture(llm: unknown = { failedSummarizeCalls: 0 }, split = "dev") {
  mkdirSync("tmp", { recursive: true });
  const dir = mkdtempSync(join("tmp", "startup-archive-"));
  paths.push(dir);
  const write = (name: string, data: unknown) => writeFileSync(join(dir, name), JSON.stringify(data));
  write("run.json", { date: "2026-01-01T00:00:00Z", options: { llm: true, split }, llm });
  write("manifest.json", [{ sessionId: "target", file: "target.sqlite", ingested: ["origin"] }]);
  write("target.sqlite", "fixture");
  return { dir, write };
}

afterEach(() => {
  for (const dir of paths.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("startup archives", () => {
  it("requires clean and coherent Summary counts in legacy archives", () => {
    const legacy = { totalCalls: 2, successCount: 2, failureCount: 0 };
    const clean = fixture({ "mem::summarize": legacy, summarizedSessions: 2 });
    expect(readStartupArchive(clean.dir).checkpoints).toHaveLength(1);
    const failed = fixture({ failedSummarizeCalls: 0, "mem::summarize": { ...legacy, failureCount: 1 } });
    expect(() => readStartupArchive(failed.dir)).toThrow(/zero failed Summary/);
    expect(() => readStartupArchive(fixture({}).dir)).toThrow(/zero failed Summary/);
  });

  it("requires a replay split and only reads unique checkpoint files inside the archive", () => {
    const { dir, write } = fixture({ failedSummarizeCalls: 0 }, "unknown");
    expect(() => readStartupArchive(dir)).toThrow(/replay split/);
    write("run.json", { date: "2026-01-01T00:00:00Z", options: { llm: false, split: "dev" } });
    write("manifest.json", [{ sessionId: "target", file: "../target.sqlite", ingested: [] }]);
    expect(() => readStartupArchive(dir)).toThrow(/invalid or duplicate checkpoint/);
  });

  it("binds SQLite, transcript and verdict bytes", async () => {
    const { dir, write } = fixture();
    write("origin.jsonl", "fixture");
    write("verdicts.ndjson", "fixture");
    const archive = readStartupArchive(dir);
    const source = { sourcePath: join(dir, "origin.jsonl") } as ReplaySession;
    const verdicts = join(dir, "verdicts.ndjson");
    const digest = () => startupInputFingerprint(archive, [source], [verdicts], { mode: "startup" });
    const frozen = await digest();
    for (const name of ["target.sqlite", "origin.jsonl", "verdicts.ndjson"]) {
      write(name, "changed");
      expect(await digest()).not.toBe(frozen);
      write(name, "fixture");
      expect(await digest()).toBe(frozen);
    }
  });

  it("refuses a startup comparison missing a checkpoint with no decisions", () => {
    const { dir, write } = fixture();
    write("summary.json", {
      run: { checkpoints: dir, startupCohortSha256: "a".repeat(64), options: { startupOnly: true, decisionKey: true } },
      summary: { sessions: 1, failedProbes: 0, decisionRecall: { items: 0, unreachable: 0, sessionStart: { n: 0, hit: 0 } } },
    });
    const scores = join(dir, "scores.ndjson");
    const compare = () => spawnSync(process.execPath, ["--import", "tsx", "eval/runner/compare.ts", dir, dir], { encoding: "utf8" });
    writeFileSync(scores, '{"sessionId":"target","decisions":[]}\n');
    expect(compare().status).toBe(0);
    writeFileSync(scores, "");
    const partial = compare();
    expect(partial.status).toBe(1);
    expect(partial.stderr).toContain("startup scores must cover every checkpoint Session exactly once");
  });
});
