import { describe, expect, it } from "vitest";
import { parseVerdicts, review, reviewSeconds } from "../eval/runner/rule-approval.js";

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
});
