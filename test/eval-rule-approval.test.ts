import { describe, expect, it } from "vitest";
import type { DecisionKey } from "../eval/runner/decision-key.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertReviewed, readReviewedIds, reviewedPath, parseVerdicts, review, reviewSeconds, selectionOptions } from "../eval/runner/rule-approval.js";

const candidate = (id: string, text: string) => ({ id, project: "p", at: "2026-01-01T00:00:00Z", text, reply: "" });

describe("rule approval review", () => {
  it("reads a verdict per candidate", () => {
    expect(parseVerdicts('x {"verdicts":[{"candidate":2,"approve":false},{"candidate":1,"approve":true}]}', 2)).toEqual([true, false]);
  });

  it("refuses a reply that skips a candidate", () => {
    expect(() => parseVerdicts('{"verdicts":[{"candidate":1,"approve":true}]}', 2)).toThrow("every candidate");
  });

  it("pairs verdicts with candidate ids", async () => {
    const complete = async () => '{"verdicts":[{"candidate":1,"approve":true},{"candidate":2,"approve":false}]}';
    const verdicts = await review([candidate("a:1", "never mock the db"), candidate("b:2", "fix this typo")], complete);
    expect(verdicts).toEqual([{ id: "a:1", approve: true }, { id: "b:2", approve: false }]);
  });

  it("estimates review time from words read and one decision each", () => {
    expect(reviewSeconds([candidate("a:1", "one two three four")])).toBeCloseTo(4 / (238 / 60) + 3);
  });

  it("retries a reply that skips a candidate, then gives up", async () => {
    const replies = ['{"verdicts":[]}', '{"verdicts":[{"candidate":1,"approve":true}]}'];
    expect(await review([candidate("a:1", "x")], async () => replies.shift()!)).toEqual([{ id: "a:1", approve: true }]);
    let calls = 0;
    await expect(review([candidate("a:1", "x")], async () => (calls++, '{"verdicts":[]}'))).rejects.toThrow("every candidate");
    expect(calls).toBe(3);
  });

  it("keeps the key's Sessions past the cap and rejects a bad cap or min-turns", () => {
    const key = { decisions: [{ id: "d1", sessionId: "origin" }], expected: [{ sessionId: "probe", decisionIds: ["d1"] }] } as unknown as DecisionKey;
    expect([...selectionOptions(40, 2, key)!.include!].sort()).toEqual(["origin", "probe"]);
    expect(selectionOptions(Number("4o"), 2, key)).toBeNull();
    expect(selectionOptions(40, 0, key)).toBeNull();
  });

  it("does not retry a provider error", async () => {
    let calls = 0;
    await expect(review([candidate("a:1", "x")], async () => { calls++; throw new Error("down"); })).rejects.toThrow("down");
    expect(calls).toBe(1);
  });

  it("names the detected rules the review never judged", () => {
    const rules = [{ sessionId: "a", turn: 1 }, { sessionId: "b", turn: 2 }, { sessionId: "b", turn: 2 }];
    expect(() => assertReviewed(rules, new Set(["a:1"]))).toThrow("1 detected rules were never reviewed (run eval:rule-approval with the same --projects, --cap, --min-turns and --key as this replay): b:2");
    expect(() => assertReviewed(rules, new Set(["a:1", "b:2"]))).not.toThrow();
  });

  it("reads the reviewed set from the latest run, not the accumulated ledger, and refuses its absence", () => {
    mkdirSync(join(process.cwd(), "tmp"), { recursive: true });
    const dir = mkdtempSync(join(process.cwd(), "tmp", "reviewed-"));
    try {
      const approved = join(dir, "approved-rules.json");
      writeFileSync(`${approved}.verdicts.ndjson`, '{"id":"a:1","approve":true}\n{"id":"b:2","approve":true}\n');
      expect(() => readReviewedIds(approved)).toThrow("rerun eval:rule-approval");
      writeFileSync(reviewedPath(approved), '["b:2"]');
      expect([...readReviewedIds(approved)]).toEqual(["b:2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
