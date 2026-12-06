import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { detectRules } from "./correction-key.js";
import { operatorInputs } from "./decision-inputs.js";
import { keyedSessionIds, readDecisionKey, type Complete, type DecisionKey } from "./decision-key.js";
import { providerComplete } from "./decision-llm.js";
import { appendDurable, readNdjson, writeJsonAtomic } from "./durable.js";
import { loadSessions, type LoadOptions } from "./replay-load.js";

// The review of the detector's candidates, standing in for the Operator: it
// sees each typed turn and the Agent reply before it, never the correction key.
const REVIEW = `You review candidate standing rules for a coding Agent. Each candidate is something its Operator typed, shown with what the Agent had just said.
Approve a candidate only when the Operator states or implies a rule that must keep holding in later, different work in the same project (do this, never that), and the typed text alone is enough to apply it.
Reject new task requests, questions, status remarks, and fixes about only the one thing just produced.
Reply with JSON only: {"verdicts":[{"candidate":<number>,"approve":true|false}]}, one entry per candidate.`;

const CORRECTION_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../tmp/eval-corrections");
const READ_WORDS_PER_SECOND = 238 / 60;
const DECIDE_SECONDS = 3;
const BATCH = 8;

export interface Candidate {
  id: string;
  project: string;
  at: string;
  text: string;
  reply: string;
}

export interface Verdict {
  id: string;
  approve: boolean;
}

export function parseVerdicts(reply: string, count: number): boolean[] {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("reply holds no JSON object");
  const rows = (JSON.parse(reply.slice(start, end + 1)) as { verdicts?: { candidate?: unknown; approve?: unknown }[] }).verdicts ?? [];
  const approved = new Array<boolean | undefined>(count).fill(undefined);
  for (const row of rows) {
    const n = Number(row.candidate);
    if (!Number.isInteger(n) || n < 1 || n > count || typeof row.approve !== "boolean") continue;
    approved[n - 1] = row.approve;
  }
  if (approved.some((a) => a === undefined)) throw new Error("reply does not judge every candidate");
  return approved as boolean[];
}

const REVIEW_ATTEMPTS = 3;

export async function review(candidates: Candidate[], complete: Complete): Promise<Verdict[]> {
  const prompt = candidates.map((c, i) => `[${i + 1}]${c.reply ? `\nAgent said: ${c.reply.slice(-600)}` : ""}\nOperator typed: ${c.text}`).join("\n\n");
  for (let attempt = 1; ; attempt++) {
    const reply = await complete(REVIEW, prompt);
    try {
      const approved = parseVerdicts(reply, candidates.length);
      return candidates.map((c, i) => ({ id: c.id, approve: approved[i] }));
    } catch (err) {
      if (attempt >= REVIEW_ATTEMPTS) throw err;
    }
  }
}

// A reviewer reads the typed text and decides; the reply is context, not read time.
export function reviewSeconds(candidates: Pick<Candidate, "text">[]): number {
  const words = candidates.reduce((n, c) => n + c.text.split(/\s+/).filter(Boolean).length, 0);
  return words / READ_WORDS_PER_SECOND + candidates.length * DECIDE_SECONDS;
}

// The candidate ids of the approval run that wrote `approvedPath`, approved or not. The verdict ledger
// accumulates across runs, so it cannot say which selection the approved file came from.
export function reviewedPath(approvedPath: string): string {
  return `${approvedPath}.reviewed.json`;
}

export function readReviewedIds(approvedPath: string): ReadonlySet<string> {
  const path = reviewedPath(approvedPath);
  if (!existsSync(path)) throw new Error(`${path} is missing: rerun eval:rule-approval for the approved file ${approvedPath}`);
  const ids: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new Error(`${path} must be a JSON array of "<sessionId>:<turn>" strings`);
  return new Set(ids as string[]);
}

// A detected rule the review never saw is neither approved nor rejected; the arm must not guess.
export function assertReviewed(rules: readonly { sessionId: string; turn: number }[], reviewed: ReadonlySet<string>): void {
  const missing = [...new Set(rules.map((r) => `${r.sessionId}:${r.turn}`).filter((id) => !reviewed.has(id)))];
  if (missing.length === 0) return;
  throw new Error(
    `${missing.length} detected rules were never reviewed (run eval:rule-approval with the same --projects, --cap, --min-turns and --key as this replay): ` +
      `${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}`,
  );
}

// The probe force-loads every Session the key names; the reviewed candidates must come from the same set.
export function selectionOptions(cap: number, minTurns: number, key: DecisionKey): Pick<LoadOptions, "cap" | "minTurns" | "include"> | null {
  if (!Number.isInteger(cap) || cap < 1 || !Number.isInteger(minTurns) || minTurns < 1) return null;
  return { cap, minTurns, include: keyedSessionIds(key) };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      projects: { type: "string" },
      root: { type: "string", default: join(homedir(), ".claude/projects") },
      cap: { type: "string", default: "40" },
      "min-turns": { type: "string", default: "2" },
      key: { type: "string", default: join(CORRECTION_DIR, "correction-key.json") },
      out: { type: "string", default: join(CORRECTION_DIR, "approved-rules.json") },
    },
  });
  const projects = (values.projects ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const keyPath = resolve(values.key as string);
  if (!existsSync(keyPath)) {
    console.error(`no correction key at ${keyPath}; run \`npm run eval:correction-key -- --projects=...\` first`);
    process.exit(2);
  }
  const key = readDecisionKey(keyPath);
  const selection = selectionOptions(Number(values.cap), Number(values["min-turns"]), key);
  if (projects.length === 0 || !selection) {
    console.error("usage: eval:rule-approval --projects=<dir>,... [--root DIR] [--cap N] [--min-turns N] [--key FILE] [--out FILE]");
    process.exit(2);
  }
  const { sessions } = loadSessions({ projects, root: resolve(values.root as string), ...selection });
  const candidates: Candidate[] = sessions.flatMap((session) => {
    const replies = new Map(
      operatorInputs(readFileSync(session.sourcePath!, "utf8"), session, true).flatMap((i) => (i.kind === "typed" ? [[i.turn, i.reply ?? ""] as const] : [])),
    );
    return detectRules(session).map((r) => ({ id: `${r.sessionId}:${r.turn}`, project: r.project, at: r.at, text: r.text, reply: replies.get(r.turn) ?? "" }));
  });
  const out = resolve(values.out as string);
  const ledger = `${out}.verdicts.ndjson`;
  const done = new Map(readNdjson<Verdict>(ledger).rows.map((v) => [v.id, v.approve]));
  const todo = candidates.filter((c) => !done.has(c.id));
  const complete = providerComplete();
  for (let i = 0; i < todo.length; i += BATCH) {
    for (const verdict of await review(todo.slice(i, i + BATCH), complete)) {
      done.set(verdict.id, verdict.approve);
      appendDurable(ledger, verdict);
    }
    console.log(`reviewed ${Math.min(i + BATCH, todo.length)}/${todo.length}`);
  }
  const approved = candidates.filter((c) => done.get(c.id) === true);
  rmSync(reviewedPath(out), { force: true });
  writeJsonAtomic(out, approved.map((c) => c.id));
  writeJsonAtomic(reviewedPath(out), candidates.map((c) => c.id));
  const seconds = reviewSeconds(candidates);
  console.log(
    `${candidates.length} candidates, ${approved.length} approved; estimated review ${Math.round(seconds)} s ` +
      `(${READ_WORDS_PER_SECOND * 60} words/min plus ${DECIDE_SECONDS} s per candidate; an estimate, not a timed Operator review); wrote ${out}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
