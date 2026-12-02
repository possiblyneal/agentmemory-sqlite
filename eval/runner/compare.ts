import { existsSync, readFileSync } from "node:fs";
import { readNdjson } from "./durable.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readStartupArchive } from "./startup-archive.js";
import { cumulativeLine, mcnemarExact, pairDecisions, refuseFailedSummaries, type DecisionRow } from "./compare-core.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ARMS = join(REPO_ROOT, "tmp", "eval-arms");

interface Summary {
  run: {
    checkpoints?: string;
    llm?: { failedSummarizeCalls?: number };
    startupCohortSha256?: string;
    options?: { startupOnly?: boolean; decisionKey?: boolean };
  };
  summary: Record<string, unknown>;
}

interface LoadedRun {
  label: string;
  rows: DecisionRow[];
  summary: Summary;
  failedSummarizeCalls: number | undefined;
}

function resolveRunDir(arg: string): string {
  const candidates = [resolve(arg), join(ARMS, arg, "out", "probe")];
  const dir = candidates.find((d) => existsSync(join(d, "scores.ndjson")) && existsSync(join(d, "summary.json")));
  if (!dir) throw new Error(`no probe output (scores.ndjson + summary.json) at ${candidates.join(" or ")}`);
  return dir;
}

function loadRun(arg: string): LoadedRun {
  const dir = resolveRunDir(arg);
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")) as Summary;
  const rows = readNdjson<DecisionRow>(join(dir, "scores.ndjson")).rows;
  // A probe pass summarizes nothing; the failures belong to the save pass it probed.
  // An arm's recorded path is inside its worktree, so its out/save copy is tried too.
  let saved: Summary["run"] | undefined;
  if (summary.run.checkpoints) {
    const runJson = [join(summary.run.checkpoints, "run.json"), join(dir, "..", "save", "checkpoints", "run.json")].find((f) => existsSync(f));
    if (!runJson) throw new Error(`${arg}: cannot read the save pass's run.json under ${summary.run.checkpoints}, so its failed summarize calls are unknown`);
    saved = JSON.parse(readFileSync(runJson, "utf8")) as Summary["run"];
    if (summary.run.options?.startupOnly) {
      const { checkpoints } = readStartupArchive(dirname(runJson));
      const scored = new Set(rows.map((row) => row.sessionId));
      if (summary.summary.sessions !== rows.length || rows.length !== checkpoints.length
        || scored.size !== rows.length || !checkpoints.every((checkpoint) => scored.has(checkpoint.sessionId))) {
        throw new Error(`${arg}: startup scores must cover every checkpoint Session exactly once`);
      }
    }
  }
  const failedSummarizeCalls = summary.run.llm?.failedSummarizeCalls ?? saved?.llm?.failedSummarizeCalls;
  return { label: arg, rows, summary, failedSummarizeCalls };
}

const SKIPPED_BRANCHES = new Set(["byProject", "typical", "byKind"]);

function numericLeaves(value: unknown, path: string[] = [], out = new Map<string, number>()): Map<string, number> {
  if (typeof value === "number") out.set(path.join("."), value);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) if (!SKIPPED_BRANCHES.has(key)) numericLeaves(child, [...path, key], out);
  }
  return out;
}

function main() {
  const [a, b, ...extra] = process.argv.slice(2);
  if (!a || !b || extra.length > 0) {
    console.error("usage: npm run eval:compare -- <dirA|labelA> <dirB|labelB>");
    process.exit(2);
  }
  const runs = [loadRun(a), loadRun(b)];
  const refusal = refuseFailedSummaries(runs);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }
  const [runA, runB] = runs;
  const startup = runs.some((run) => run.summary.run.options?.startupOnly);
  if (startup) {
    const digest = runA.summary.run.startupCohortSha256;
    if (!digest || !/^[0-9a-f]{64}$/.test(digest) || runs.some((run) => !run.summary.run.checkpoints
      || !run.summary.run.options?.startupOnly || run.summary.run.startupCohortSha256 !== digest)) {
      throw new Error("startup-only arms require the same checkpoint, transcript, key and verdict inputs");
    }
    for (const run of runs) {
      const decisions = run.rows.flatMap((row) => row.decisions ?? []);
      const reachable = decisions.filter((decision) => decision.reachable !== false);
      const reported = run.summary.summary.decisionRecall as {
        items?: number; unreachable?: number; sessionStart?: { n?: number; hit?: number };
      } | undefined;
      if (!run.summary.run.options?.decisionKey || run.summary.summary.failedProbes !== 0
        || reported?.items !== reachable.length || reported.unreachable !== decisions.length - reachable.length
        || reported.sessionStart?.n !== reachable.length
        || reported.sessionStart.hit !== reachable.filter((decision) => decision.sessionStart === true).length) {
        throw new Error("startup-only comparison requires two successful scored probes");
      }
    }
    if (runs.some((run) => run.rows.some((row) => row.decisions?.some((decision) =>
      decision.promptSubmit !== false || decision.promptSubmitByTurn !== undefined)))) {
      throw new Error("startup-only arms cannot include prompt-submit verdicts");
    }
  }
  const p = pairDecisions(runA.rows, runB.rows);
  const paired = p.both + p.aOnly + p.bOnly + p.neither;
  if (startup && runs.some((run) => run.rows.reduce((count, row) =>
    count + (row.decisions ?? []).filter((decision) => decision.reachable !== false).length, 0) !== paired)) {
    throw new Error("startup-only arms did not produce the same reachable decision items");
  }
  console.log(`decision items delivered ${startup ? "at session start" : "by either surface"}, ${paired} paired reachable items`);
  console.log(`  A ${runA.label}: ${p.aDelivered}`);
  console.log(`  B ${runB.label}: ${p.bDelivered}`);
  console.log(`  both ${p.both}   A-only ${p.aOnly}   B-only ${p.bOnly}   neither ${p.neither}`);
  console.log(`  exact McNemar p (two-sided) = ${mcnemarExact(p.aOnly, p.bOnly).toPrecision(3)}`);
  if (!startup) console.log(cumulativeLine(runA, runB));

  const left = numericLeaves(runA.summary.summary);
  const right = numericLeaves(runB.summary.summary);
  console.log("\nreplay metrics (A | B)");
  for (const [key, av] of left) {
    const bv = right.get(key);
    if (bv !== undefined) console.log(`  ${key.padEnd(48)} ${String(av).padStart(14)} | ${bv}`);
  }
}

main();
