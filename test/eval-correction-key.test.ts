import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectRules, findSuperseded, type CorrectionKey } from "../eval/runner/correction-key.js";
import { ruleAudit } from "../eval/runner/correction-report.js";
import type { Complete } from "../eval/runner/decision-key.js";
import type { SessionScore } from "../eval/runner/replay-score.js";
import type { ReplaySession } from "../eval/runner/replay-transcript.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function session(id: string, startedAt: string, turns: string[]): ReplaySession {
  return {
    id,
    project: "shop",
    cwd: "/synthetic/shop",
    startedAt,
    userTurns: turns.map((text, i) => ({ turn: i, text, timestamp: startedAt }) as ReplaySession["userTurns"][number]),
    fileUses: [],
    fileMentions: [],
    compactedAfter: [],
  };
}

const key = (decisions: CorrectionKey["decisions"], superseded: Record<string, string> = {}): CorrectionKey =>
  ({ decisions, expected: [], superseded }) as unknown as CorrectionKey;

describe("detectRules", () => {
  it("keeps only the typed turns the correction cue matches, with their turn numbers", () => {
    const s = session("s1", "2026-01-01T00:00:00Z", ["add a retry to the fetcher", "don't use mocks in the integration tests", "go ahead"]);
    expect(detectRules(s).map((r) => [r.sessionId, r.turn, r.text])).toEqual([["s1", 1, "don't use mocks in the integration tests"]]);
  });
});

describe("findSuperseded", () => {
  it("asks the model about later same-project corrections that bear on one, and caches each verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "corr-"));
    dirs.push(dir);
    const sessions = [session("a", "2026-01-01T00:00:00Z", []), session("b", "2026-01-02T00:00:00Z", [])];
    const decisions = [
      { id: "d1", sessionId: "a", project: "shop", source: "typed" as const, text: "never use mocks in the integration tests", turn: 1 },
      { id: "d2", sessionId: "b", project: "shop", source: "typed" as const, text: "mocks in the integration tests are fine now", turn: 2 },
    ];
    let calls = 0;
    const complete: Complete = async () => {
      calls++;
      return '{"supersedes": true}';
    };
    const cache = join(dir, "cache.ndjson");
    const first = await findSuperseded(key(decisions), sessions, complete, cache);
    const second = await findSuperseded(key(decisions), sessions, complete, cache);
    expect(first).toEqual({ d1: "d2" });
    expect(second).toEqual({ d1: "d2" });
    expect(calls).toBe(1);
  });
});

describe("ruleAudit", () => {
  const decisions = [
    { id: "d1", sessionId: "a", project: "shop", source: "typed" as const, text: "x", turn: 1 },
    { id: "d2", sessionId: "b", project: "shop", source: "typed" as const, text: "y", turn: 2 },
  ];
  const score = (startedAt: string, pinned: Array<{ sessionId: string; turn: number }>, blockChars: number) =>
    ({ startedAt, rules: { written: pinned.length, pinned, blockChars } }) as unknown as SessionScore;

  it("separates supported, unsupported and stale pinned rules and reports growth per active week", () => {
    const startedAt = new Map([["a", "2026-01-01T00:00:00Z"], ["b", "2026-01-02T00:00:00Z"]]);
    const detected = [
      { sessionId: "a", turn: 1, project: "shop" },
      { sessionId: "a", turn: 5, project: "shop" },
    ];
    const audit = ruleAudit(
      key(decisions, { d1: "d2" }),
      [score("2026-01-03T00:00:00Z", [{ sessionId: "a", turn: 1 }, { sessionId: "a", turn: 5 }], 4000)],
      detected,
      startedAt,
      2,
    );
    expect(audit).toMatchObject({
      detectedRules: 2,
      detectedSupported: 1,
      keyCorrectionsDetected: 1,
      detectedPerOperatorWeek: 1,
      pinnedDistinct: 2,
      pinnedDistinctUnsupported: 1,
      pinnedInstances: 2,
      pinnedInstancesUnsupported: 1,
      pinnedInstancesStale: 1,
      maxRulesBlockShare: 0.5,
    });
  });
});
