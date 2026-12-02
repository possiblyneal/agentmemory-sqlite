import { describe, expect, it } from "vitest";
import {
  matchLate,
  mootShare,
  pairCalls,
  tally,
  type DaemonRecord,
  type HookCall,
} from "../eval/runner/late-completions-core.js";

const T0 = Date.parse("2026-11-30T00:00:00.000Z");
const call = (id: string, at: number, timedOut: boolean, sessionId = "s"): HookCall => ({
  requestId: id,
  sessionId,
  source: "prompt-submit",
  sentAt: T0 + at,
  ms: timedOut ? 2500 : 400,
  timedOut,
});
const record = (at: number, injected: unknown[], sessionId = "s"): DaemonRecord => ({
  sessionId,
  source: "prompt-submit",
  at: new Date(T0 + at).toISOString(),
  injected,
});

describe("pairCalls", () => {
  it("separates a delivered Injection from a late completion the hook abandoned", () => {
    const paired = pairCalls(
      [call("a", 0, false), call("b", 10_000, true), call("c", 20_000, true)],
      [record(400, [1]), record(14_000, [1]), record(26_000, [])],
    );
    const byId = Object.fromEntries(paired.map((p) => [p.call.requestId, p]));
    expect(byId.a.outcome).toBe("delivered-useful");
    expect(byId.b.outcome).toBe("late-useful");
    expect(byId.b.completedMs).toBe(4000);
    expect(byId.c.outcome).toBe("late-empty");
  });

  it("leaves a call with no record unrecorded and never lends a record to the next call", () => {
    const paired = pairCalls([call("a", 0, true), call("b", 10_000, false)], [record(10_400, [1])]);
    const byId = Object.fromEntries(paired.map((p) => [p.call.requestId, p]));
    expect(byId.a.outcome).toBe("unrecorded");
    expect(byId.b.outcome).toBe("delivered-useful");
  });

  it("keeps Sessions apart", () => {
    const paired = pairCalls(
      [call("a", 0, true, "x"), call("b", 0, false, "y")],
      [record(5000, [1], "x"), record(300, [1], "y")],
    );
    expect(paired.map((p) => p.outcome).sort()).toEqual(["delivered-useful", "late-useful"]);
  });
});

describe("tally", () => {
  it("counts daemon-recorded Injections against hook deliveries", () => {
    const t = tally(
      pairCalls([call("a", 0, false), call("b", 10_000, true)], [record(400, [1]), record(14_000, [1])]),
    );
    expect(t.daemonRecorded).toBe(2);
    expect(t.hookDelivered).toBe(1);
    expect(t.lateUsefulShare).toBe(0.5);
    expect(t.lateLagMs.max).toBe(4000);
  });
});

describe("matchLate", () => {
  it("claims each record once, nearest first, within the window", () => {
    expect(matchLate([0, 1000], [500, 20_000], 5000)).toEqual([0]);
    expect(matchLate([0, 1000], [500, 1500], 5000)).toEqual([0, 1]);
  });
});

describe("mootShare", () => {
  it("counts items the Session touched within the delay", () => {
    expect(mootShare([1000, 20_000, null], 5000)).toEqual({ n: 2, moot: 1 });
  });
});
