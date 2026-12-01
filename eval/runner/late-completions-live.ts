import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { matchLate, mootShare } from "./late-completions-core.js";
import { INJECT_TIMEOUT_MS } from "../../src/hooks/_missed-injection.js";

// Read-only look at the Operator's live record (#595), over a COPY of the store
// (VACUUM INTO from a read-only handle), never the daemon on 3111:
//   1. Missed Injection rows (hook gave up) joined by time to daemon Injection
//      Records written just after the give-up instant, against shifted controls.
//   2. For prompt-submit records with evidence files, how soon the Session
//      touched them after the Injection: the text-fixed delivery-delay sweep.
// Output holds aggregates only; the copy and the Session ids stay under tmp/.
const { values } = parseArgs({
  options: {
    store: { type: "string", default: "tmp/595/live-copy.sqlite" },
    missed: { type: "string", default: `${process.env.HOME}/.agentmemory/missed-injections.jsonl` },
    window: { type: "string", default: "60000" },
    out: { type: "string", default: "tmp/595/live-analysis.json" },
  },
});
const WINDOW_MS = Number(values.window);
const SHIFTS_MS = [-1, 1, -2, 2, -3, 3, -5, 5, -7, 7].map((m) => m * 600_000);

interface Rec {
  sessionId: string;
  source: string;
  at: string;
  injected: Array<{ kind: string; id: string; files?: string[] }>;
}

const db = new DatabaseSync(resolve(values.store!), { readOnly: true });
const records = (db.prepare("SELECT value FROM kv WHERE scope = 'mem:injections'").all() as { value: string }[])
  .map((r) => JSON.parse(r.value) as Rec)
  .filter((r) => r.source === "prompt-submit");
const from = Math.min(...records.map((r) => Date.parse(r.at)));
const to = Math.max(...records.map((r) => Date.parse(r.at)));

const missed = readFileSync(values.missed!, "utf8")
  .split("\n")
  .filter(Boolean)
  .flatMap((l) => {
    try {
      return [JSON.parse(l) as { at: string; hook: string; reason: string }];
    } catch {
      return [];
    }
  })
  .filter((m) => m.hook === "prompt-submit" && Date.parse(m.at) >= from && Date.parse(m.at) <= to);
const timeouts = missed.filter((m) => m.reason === "timeout").map((m) => Date.parse(m.at));
const recordAt = records.map((r) => Date.parse(r.at));

const matched = matchLate(timeouts, recordAt, WINDOW_MS);
const control = SHIFTS_MS.map((s) => matchLate(timeouts.map((t) => t + s), recordAt, WINDOW_MS).length);
const controlMean = control.reduce((a, b) => a + b, 0) / control.length;

// Records after the give-up instant that exceed chance are the candidate late
// completions; their size is `matched - controlMean`, an estimate, not a pairing.
const matchedSet = new Set(matched);
const nonEmpty = (r: Rec) => r.injected.length > 0;
const late = records.filter((_, i) => matchedSet.has(i));
const rest = records.filter((_, i) => !matchedSet.has(i));

function firstUseAfterMs(r: Rec): Array<number | null> {
  const rows = db
    .prepare("SELECT value FROM kv WHERE scope = ?")
    .all(`mem:obs:${r.sessionId}`) as { value: string }[];
  const obs = rows.map((x) => JSON.parse(x.value) as { timestamp: string; files?: string[]; subtitle?: string; narrative?: string });
  const at = Date.parse(r.at);
  return r.injected
    .filter((ref) => (ref.files ?? []).length > 0)
    .map((ref) => {
      const uses = obs
        .filter((o) => Date.parse(o.timestamp) > at)
        .filter(
          (o) =>
            (o.files ?? []).some((f) => ref.files!.some((e) => f === e || f.endsWith(`/${e}`) || e.endsWith(`/${f}`))) ||
            `${o.subtitle ?? ""} ${o.narrative ?? ""}`.includes(ref.id),
        )
        .map((o) => Date.parse(o.timestamp) - at);
      return uses.length ? Math.min(...uses) : null;
    });
}

const items = records.filter(nonEmpty).flatMap(firstUseAfterMs);
const lateItems = late.filter(nonEmpty).flatMap(firstUseAfterMs);
const DELAYS_MS = [INJECT_TIMEOUT_MS, 5000, 10_000, 30_000, 60_000];
const sweep = DELAYS_MS.map((d) => ({ delayMs: d, ...mootShare(items, d) }));
const used = (xs: Array<number | null>) => ({ items: xs.length, used: xs.filter((x) => x !== null).length });

const result = {
  window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
  promptSubmitRecords: records.length,
  promptSubmitNonEmpty: records.filter(nonEmpty).length,
  missedPromptSubmit: missed.length,
  missedTimeout: timeouts.length,
  windowMs: WINDOW_MS,
  matchedLateCandidates: matched.length,
  controlMatches: control,
  controlMean,
  excessOverChance: matched.length - controlMean,
  lateCandidateNonEmpty: late.filter(nonEmpty).length,
  restNonEmpty: rest.filter(nonEmpty).length,
  scorableItems: used(items),
  lateCandidateItems: used(lateItems),
  mootSweep: sweep,
};
writeFileSync(resolve(values.out!), JSON.stringify(result, null, 2) + "\n");
console.log(JSON.stringify(result, null, 2));
