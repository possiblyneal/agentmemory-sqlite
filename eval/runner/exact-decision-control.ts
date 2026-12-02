import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MANIFEST, type Checkpoint } from "./replay-checkpoints.js";
import { readDecisionKey, type Decision } from "./decision-key.js";
import { operatorInputs, type OperatorInput } from "./decision-inputs.js";
import { loadSessions } from "./replay-load.js";
import { readNdjson, writeJsonAtomic } from "./durable.js";
import { MISS_LABELS, type MissLabel } from "./decision-attribution.js";
import type { SessionScore } from "./replay-score.js";

// #596: copy a baseline save pass's checkpoints and change one thing, whether
// a verified key decision is in its origin Session's Summary. Ranking code,
// render budget and deadline are untouched; the probe pass reruns unchanged.
//   front:  the exact decision becomes the Summary's first decision (the upper bound)
//   append: it is added after the Summary's own decisions (where a fix would put it)
const MODES = ["front", "append"] as const;
type Mode = (typeof MODES)[number];

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

function sourceSnippet(input: OperatorInput | undefined): string | undefined {
  if (!input) return undefined;
  const text = input.kind === "typed" ? input.text : (input.questions[0]?.question ?? "");
  const snippet = norm(text).slice(0, 60);
  return snippet === "" ? undefined : snippet;
}

function sessionObservationText(db: DatabaseSync, sessionId: string): string {
  const rows = db.prepare("select value from kv where scope = ?").all(`mem:obs:${sessionId}`) as Array<{ value: string }>;
  return norm(rows.map((r) => r.value).join("\n"));
}

interface Applied {
  checkpoint: string;
  decisionId: string;
  label: MissLabel;
  verified: boolean;
  applied: boolean;
  chars: number;
}

function main() {
  const { values } = parseArgs({
    options: {
      from: { type: "string" },
      baseline: { type: "string" },
      out: { type: "string" },
      mode: { type: "string" },
      projects: { type: "string" },
      root: { type: "string" },
      cap: { type: "string", default: "40" },
      "min-turns": { type: "string", default: "2" },
      key: { type: "string", default: "tmp/eval-replay/decision-key.json" },
    },
  });
  const mode = values.mode as Mode;
  if (!values.from || !values.baseline || !values.out || !values.projects || !values.root || !MODES.includes(mode)) {
    console.error("usage: exact-decision-control --from <save checkpoints> --baseline <probe scores.ndjson> --out <dir> --mode front|append --projects a,b --root DIR [--cap N] [--min-turns N] [--key FILE]");
    process.exit(2);
  }
  const key = readDecisionKey(resolve(values.key as string));
  const byId = new Map<string, Decision>(key.decisions.map((d) => [d.id, d]));
  const loaded = loadSessions({ projects: values.projects.split(","), root: resolve(values.root), cap: Number(values.cap), minTurns: Number(values["min-turns"]) });
  const inputsBySession = new Map(loaded.sessions.map((s) => [s.id, s.sourcePath ? operatorInputs(readFileSync(s.sourcePath, "utf8"), s) : []]));

  const from = resolve(values.from);
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const checkpoints = JSON.parse(readFileSync(join(from, MANIFEST), "utf8")) as Checkpoint[];
  const scores = readNdjson<SessionScore>(resolve(values.baseline)).rows;
  const applied: Applied[] = [];

  for (const checkpoint of checkpoints) {
    copyFileSync(join(from, checkpoint.file), join(out, checkpoint.file));
    const score = scores.find((s) => s.sessionId === checkpoint.sessionId);
    const db = new DatabaseSync(join(out, checkpoint.file));
    try {
      const touched = new Map<string, string[]>();
      for (const outcome of score?.decisions ?? []) {
        const label = outcome.where as MissLabel | undefined;
        if (!outcome.reachable || !label || !MISS_LABELS.includes(label)) continue;
        const decision = byId.get(outcome.decisionId);
        if (!decision) continue;
        const missing = label === "not-in-summary" || label === "beyond-render-cap";
        const inputs = inputsBySession.get(decision.sessionId) ?? [];
        const snippet = sourceSnippet(inputs[Number(decision.id.split(".")[1]) - 1]);
        const verified = snippet !== undefined && sessionObservationText(db, decision.sessionId).includes(snippet);
        const row = { checkpoint: checkpoint.file, decisionId: decision.id, label, verified, applied: false, chars: 0 };
        if (missing && verified) {
          const list = touched.get(decision.sessionId) ?? readKeyDecisions(db, decision.sessionId);
          if (!list.includes(decision.text)) {
            if (mode === "front") list.unshift(decision.text);
            else list.push(decision.text);
            row.applied = true;
            row.chars = decision.text.length;
          }
          touched.set(decision.sessionId, list);
        }
        applied.push(row);
      }
      for (const [sessionId, list] of touched) writeKeyDecisions(db, sessionId, list);
    } finally {
      db.close();
    }
  }
  copyFileSync(join(from, MANIFEST), join(out, MANIFEST));
  if (existsSync(join(from, "run.json"))) copyFileSync(join(from, "run.json"), join(out, "run.json"));
  writeJsonAtomic(join(out, "control.json"), { mode, applied });
  const count = (p: (a: Applied) => boolean) => applied.filter(p).length;
  console.log(
    `${mode}: ${applied.length} labelled items, ${count((a) => a.verified)} verified in Observations, ` +
      `${count((a) => a.applied)} decisions written (${applied.reduce((n, a) => n + a.chars, 0)} chars) into ${out}`,
  );
}

function readKeyDecisions(db: DatabaseSync, sessionId: string): string[] {
  const row = db.prepare("select value from kv where scope = ? and key = ?").get("mem:summaries", sessionId) as { value: string } | undefined;
  return row ? [...((JSON.parse(row.value) as { keyDecisions?: string[] }).keyDecisions ?? [])] : [];
}

function writeKeyDecisions(db: DatabaseSync, sessionId: string, list: string[]) {
  const row = db.prepare("select value from kv where scope = ? and key = ?").get("mem:summaries", sessionId) as { value: string } | undefined;
  if (!row) return;
  const summary = JSON.parse(row.value) as Record<string, unknown>;
  summary.keyDecisions = list;
  db.prepare("update kv set value = ? where scope = ? and key = ?").run(JSON.stringify(summary), "mem:summaries", sessionId);
}

main();
