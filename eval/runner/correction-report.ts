import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { detectRules, type CorrectionKey } from "./correction-key.js";
import { readNdjson } from "./durable.js";
import { readDecisionKey } from "./decision-key.js";
import { loadSessions } from "./replay-load.js";
import type { SessionScore } from "./replay-score.js";

const SESSION_START_BUDGET = 2000;

// The Rules a treatment run pinned, against the correction key: how many are
// supported by it, how many a later correction had already replaced, and how
// fast the rule set grows per week of Operator activity. Aggregates only.
export function ruleAudit(
  key: CorrectionKey,
  scores: SessionScore[],
  detected: Array<{ sessionId: string; turn: number; project: string }>,
  startedAt: ReadonlyMap<string, string>,
  activeWeeks: number,
) {
  const keyed = new Map(key.decisions.filter((d) => d.turn !== undefined).map((d) => [`${d.sessionId}\t${d.turn}`, d.id]));
  const byId = new Map(key.decisions.map((d) => [d.id, d]));
  const supported = (r: { sessionId: string; turn: number }) => keyed.has(`${r.sessionId}\t${r.turn}`);
  const stale = (r: { sessionId: string; turn: number }, probeStart: string) => {
    const newer = byId.get(key.superseded?.[keyed.get(`${r.sessionId}\t${r.turn}`) ?? ""] ?? "");
    return newer !== undefined && (startedAt.get(newer.sessionId) ?? "~") < probeStart;
  };
  const uniquePinned = new Map<string, { sessionId: string; turn: number }>();
  let instances = 0;
  let staleInstances = 0;
  let unsupportedInstances = 0;
  const shares: number[] = [];
  for (const score of scores) {
    const rules = score.rules;
    if (!rules) continue;
    shares.push(rules.blockChars / 4 / SESSION_START_BUDGET);
    for (const r of rules.pinned) {
      uniquePinned.set(`${r.sessionId}\t${r.turn}`, r);
      instances++;
      if (!supported(r)) unsupportedInstances++;
      if (stale(r, score.startedAt)) staleInstances++;
    }
  }
  const pinned = [...uniquePinned.values()];
  const keyTurns = new Set(keyed.keys());
  const detectedKeys = new Set(detected.map((r) => `${r.sessionId}\t${r.turn}`));
  return {
    detectedRules: detected.length,
    detectedSupported: detected.filter(supported).length,
    keyCorrections: key.decisions.length,
    keyCorrectionsDetected: [...keyTurns].filter((k) => detectedKeys.has(k)).length,
    activeWeeks,
    detectedPerOperatorWeek: Number((detected.length / Math.max(activeWeeks, 1)).toFixed(2)),
    probedSessions: scores.filter((s) => s.rules).length,
    pinnedDistinct: pinned.length,
    pinnedDistinctUnsupported: pinned.filter((r) => !supported(r)).length,
    pinnedInstances: instances,
    pinnedInstancesUnsupported: unsupportedInstances,
    pinnedInstancesStale: staleInstances,
    maxRulesBlockShare: Number(Math.max(0, ...shares).toFixed(3)),
  };
}

function weeksOf(starts: string[]): number {
  return new Set(starts.map((s) => {
    const d = new Date(s);
    return `${d.getUTCFullYear()}-${Math.floor((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / (7 * 86_400_000))}`;
  })).size;
}

function main(): void {
  const { values } = parseArgs({
    options: {
      projects: { type: "string" },
      root: { type: "string", default: join(homedir(), ".claude/projects") },
      cap: { type: "string", default: "40" },
      "min-turns": { type: "string", default: "2" },
      key: { type: "string" },
      treatment: { type: "string" },
    },
  });
  if (!values.projects || !values.key || !values.treatment) {
    console.error("usage: correction-report --projects=<dir>,... --key FILE --treatment <probe dir> [--root DIR] [--cap N] [--min-turns N]");
    process.exit(2);
  }
  const key = readDecisionKey(resolve(values.key)) as CorrectionKey;
  const { sessions } = loadSessions({
    projects: values.projects.split(",").map((p) => p.trim()).filter(Boolean),
    root: resolve(values.root as string),
    cap: Number(values.cap),
    minTurns: Number(values["min-turns"]),
  });
  const scores = readNdjson<SessionScore>(join(resolve(values.treatment), "scores.ndjson")).rows;
  const probed = new Set(scores.map((s) => s.sessionId));
  const inScope = sessions.filter((s) => probed.has(s.id) || sessions.some((p) => probed.has(p.id) && p.project === s.project && s.startedAt < p.startedAt));
  const detected = inScope.flatMap(detectRules);
  const startedAt = new Map(sessions.map((s) => [s.id, s.startedAt]));
  console.log(JSON.stringify(ruleAudit(key, scores, detected, startedAt, weeksOf(inScope.map((s) => s.startedAt))), null, 2));
}

if (process.argv[1]?.endsWith("correction-report.ts")) main();
