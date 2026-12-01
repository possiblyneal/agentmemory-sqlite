import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { CORRECTION_PROMPTS, findSuperseded, type CorrectionKey } from "./correction-key.js";
import { operatorInputs } from "./decision-inputs.js";
import { buildDecisionKey, keyedSessionIds, loadOrBuildKey, unreachableOrigins, unreachableWarning } from "./decision-key.js";
import { providerComplete } from "./decision-llm.js";
import { loadSessions } from "./replay-load.js";

// Private: the key quotes the Operator's transcripts, so it stays under tmp/.
export const CORRECTION_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../tmp/eval-corrections");
export const CORRECTION_KEY_PATH = join(CORRECTION_DIR, "correction-key.json");

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      projects: { type: "string" },
      root: { type: "string", default: join(homedir(), ".claude/projects") },
      cap: { type: "string", default: "40" },
      "min-turns": { type: "string", default: "2" },
      out: { type: "string", default: CORRECTION_KEY_PATH },
      rebuild: { type: "boolean", default: false },
    },
  });
  const projects = (values.projects ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const cap = Number(values.cap);
  const minTurns = Number(values["min-turns"]);
  if (projects.length === 0 || !Number.isInteger(cap) || cap < 1 || !Number.isInteger(minTurns) || minTurns < 1) {
    console.error("usage: eval:correction-key --projects=<dir>,... [--root DIR] [--cap N] [--min-turns N] [--out FILE] [--rebuild]");
    process.exit(2);
  }
  const out = resolve(values.out as string);
  const loadOpts = { projects, root: resolve(values.root as string), cap, minTurns };
  const { sessions } = loadSessions(loadOpts);
  const { key, reused } = await loadOrBuildKey(out, values.rebuild === true, async (progressPath) => {
    const complete = providerComplete();
    console.log(`building the correction key from ${sessions.length} Sessions`);
    const entries = sessions.map((session) => ({ session, inputs: operatorInputs(readFileSync(session.sourcePath!, "utf8"), session, true) }));
    const built = await buildDecisionKey(entries, complete, new Date(), progressPath, CORRECTION_PROMPTS);
    const superseded = await findSuperseded(built, sessions, complete, `${out}.supersede.ndjson`);
    return { ...built, superseded } as CorrectionKey;
  });
  const replayable = loadSessions({ ...loadOpts, include: keyedSessionIds(key) }).sessions;
  const warning = unreachableWarning(unreachableOrigins(key, new Set(replayable.map((s) => s.id))));
  if (warning) console.error(`warning: ${warning}`);
  console.log(
    `${reused ? "reused" : "wrote"} ${out}: ${key.decisions.length} corrections, ` +
      `${key.expected.length} prompts repeating one, ${key.expected.reduce((n, e) => n + e.decisionIds.length, 0)} items, ` +
      `${Object.keys((key as CorrectionKey).superseded ?? {}).length} superseded`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
