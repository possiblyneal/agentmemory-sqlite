import { percentile } from "./burst-core.js";

// A hook call as the hook sees it, tagged with an opaque request id the daemon
// never receives: the hook makes one call per Session at a time, so the id plus
// the Session and the send time pins the daemon's Injection Record to it.
export interface HookCall {
  requestId: string;
  sessionId: string;
  source: "prompt-submit" | "session-start";
  sentAt: number;
  ms: number;
  timedOut: boolean;
}

export interface DaemonRecord {
  sessionId: string;
  source: string;
  at: string;
  injected: unknown[];
}

export type Outcome =
  | "delivered-useful"
  | "delivered-empty"
  | "late-useful"
  | "late-empty"
  | "unrecorded";

export interface Paired {
  call: HookCall;
  record?: DaemonRecord;
  completedMs?: number;
  outcome: Outcome;
}

export function pairCalls(calls: HookCall[], records: DaemonRecord[]): Paired[] {
  const paired: Paired[] = [];
  const keys = new Set(calls.map((c) => `${c.sessionId}|${c.source}`));
  for (const key of keys) {
    const mine = calls.filter((c) => `${c.sessionId}|${c.source}` === key).sort((a, b) => a.sentAt - b.sentAt);
    const recs = records
      .filter((r) => `${r.sessionId}|${r.source}` === key)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    mine.forEach((call, i) => {
      const until = mine[i + 1]?.sentAt ?? Infinity;
      const record = recs.find((r) => Date.parse(r.at) >= call.sentAt && Date.parse(r.at) < until);
      paired.push(classify(call, record));
    });
  }
  return paired;
}

function classify(call: HookCall, record: DaemonRecord | undefined): Paired {
  if (!record) return { call, outcome: "unrecorded" };
  const useful = record.injected.length > 0;
  const completedMs = Date.parse(record.at) - call.sentAt;
  const outcome: Outcome = call.timedOut
    ? useful ? "late-useful" : "late-empty"
    : useful ? "delivered-useful" : "delivered-empty";
  return { call, record, completedMs, outcome };
}

export interface Tally {
  calls: number;
  counts: Record<Outcome, number>;
  daemonRecorded: number;
  hookDelivered: number;
  lateUsefulShare: number;
  lateLagMs: { p50: number; p95: number; max: number };
}

export function tally(paired: Paired[]): Tally {
  const counts: Record<Outcome, number> = {
    "delivered-useful": 0,
    "delivered-empty": 0,
    "late-useful": 0,
    "late-empty": 0,
    unrecorded: 0,
  };
  for (const p of paired) counts[p.outcome]++;
  const daemonUseful = counts["delivered-useful"] + counts["late-useful"];
  const lag = paired
    .filter((p) => p.outcome === "late-useful")
    .map((p) => p.completedMs!)
    .sort((a, b) => a - b);
  return {
    calls: paired.length,
    counts,
    daemonRecorded: daemonUseful,
    hookDelivered: counts["delivered-useful"],
    lateUsefulShare: daemonUseful === 0 ? 0 : counts["late-useful"] / daemonUseful,
    lateLagMs: {
      p50: Math.round(percentile(lag, 50)),
      p95: Math.round(percentile(lag, 95)),
      max: Math.round(lag.at(-1) ?? 0),
    },
  };
}

// Live store: a Missed Injection row has no id, only the instant the hook gave
// up (send time + the deadline). A daemon record written after that instant and
// within `windowMs` is a candidate late completion; each row claims at most one
// record and each record at most one row, earliest first. Returns the matched
// record indexes.
export function matchLate(missedAt: number[], recordAt: number[], windowMs: number): number[] {
  const taken = new Set<number>();
  for (const m of [...missedAt].sort((a, b) => a - b)) {
    let best = -1;
    for (let i = 0; i < recordAt.length; i++) {
      const d = recordAt[i] - m;
      if (taken.has(i) || d < 0 || d > windowMs) continue;
      if (best < 0 || recordAt[i] < recordAt[best]) best = i;
    }
    if (best >= 0) {
      taken.add(best);
    }
  }
  return [...taken];
}

// An item is moot at delivery delay `delayMs` when the Session already touched
// its evidence file within that delay of the on-time Injection, so the late
// text arrives after the Agent acted without it.
export function mootShare(firstUseAfterMs: Array<number | null>, delayMs: number): { n: number; moot: number } {
  const used = firstUseAfterMs.filter((x): x is number => x !== null);
  return { n: used.length, moot: used.filter((x) => x <= delayMs).length };
}
