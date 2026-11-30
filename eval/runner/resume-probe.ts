import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CHARS_PER_TOKEN } from "../../src/utils/tokens.js";
import { isOperatorTurn } from "../../src/utils/operator-turn.js";
import { appendDurable, repairNdjson, writeJsonAtomic } from "./durable.js";
import { isMainTranscriptName } from "./replay-transcript.js";
import { openSplit, selectSplit } from "./split.js";

export type Entry = Record<string, any>;

export interface Resume {
  id: string;
  sessionId: string;
  index: number;
  injection: string;
}

export interface PostResumeKey {
  operatorTurns: string[];
  agentActions: string[];
}

export interface ArmInput {
  resumeInjection: string;
  priorInjections: string[];
}

// A treatment arm: the recorded resume Injection and the Injections the Agent
// still holds since the last compaction in, the treatment's Injection text out.
export interface Arm {
  name: string;
  apply(input: ArmInput): string;
}

export interface ReaderReply {
  text: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
export type Reader = (system: string, user: string) => Promise<ReaderReply>;

export interface Verdict {
  correct: boolean;
  invented: boolean;
  missed: boolean;
}

export interface ResumeRow {
  id: string;
  sessionId: string;
  key: PostResumeKey;
  arms: { arm: string; answer: string; verdict: Verdict }[];
  usage: Usage;
  judgeUsage: Usage;
}

export const CONTROL = "control";
const MAX_OPERATOR_TURNS = 3;
const MAX_AGENT_ACTIONS = 8;
const RESULT_CHARS = 1000;
const INPUT_CHARS = 1500;
const ACTION_CHARS = 300;
const CUT_MARK = "[earlier conversation cut]\n";

// A killed run leaves at most a torn last line, which is dropped; a corrupt
// line anywhere else means the file is not a transcript.
export function parseEntries(text: string): Entry[] {
  const lines = text.split("\n");
  const entries: Entry[] = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      if (i !== lines.length - 1) throw new Error(`line ${i + 1} is not JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
  return entries;
}

// Streams a transcript of any size line by line. A torn last line is dropped,
// as in parseEntries; a corrupt line anywhere else fails.
export async function readEntries(file: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  let bad: { n: number; msg: string } | undefined;
  let n = 0;
  for await (const line of createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
    n++;
    if (!line.trim()) continue;
    if (bad) throw new Error(`${file}: line ${bad.n} is not JSON: ${bad.msg}`);
    try {
      entries.push(JSON.parse(line));
    } catch (err) {
      bad = { n, msg: err instanceof Error ? err.message : String(err) };
    }
  }
  return entries;
}

export interface ResumeCandidate {
  resume: Resume;
  usable: boolean;
}

// Every resume in one transcript is its own item; one with nothing after it
// has no key and is not usable.
export function resumeCandidates(entries: Entry[], sessionId: string): ResumeCandidate[] {
  return findResumes(entries, sessionId).map((resume) => ({ resume, usable: postResumeKey(entries, resume.index) !== null }));
}

const hookOf = (e: Entry): { name: string; event: string; content: string } | undefined => {
  const a = e.type === "attachment" ? e.attachment : undefined;
  if (!a || a.type !== "hook_success" || typeof a.hookName !== "string") return undefined;
  return { name: a.hookName, event: String(a.hookEvent ?? a.hookName.split(":")[0]), content: typeof a.content === "string" ? a.content : "" };
};

const isCompaction = (e: Entry) => e.type === "system" && e.subtype === "compact_boundary";
const isSessionStart = (e: Entry) => hookOf(e)?.event === "SessionStart";

function blocks(content: unknown): Entry[] {
  return Array.isArray(content) ? (content as Entry[]) : [];
}

function userText(e: Entry): string {
  const content = e.message?.content;
  if (typeof content === "string") return content.trim();
  return blocks(content)
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => (b.text as string).trim())
    .join("\n")
    .trim();
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  return blocks(content)
    .filter((b) => typeof b?.text === "string")
    .map((b) => b.text as string)
    .join("\n");
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

// A user entry the Operator typed; tool results, meta entries, compaction
// summaries and sidechains are not.
function operatorText(e: Entry): string | undefined {
  if (e.type !== "user" || e.isMeta === true || e.isCompactSummary === true || e.isSidechain === true) return undefined;
  const text = userText(e);
  return text && isOperatorTurn(text) && !/^<task-notification>/.test(text) ? text : undefined;
}

export function findResumes(entries: Entry[], sessionId: string): Resume[] {
  const out: Resume[] = [];
  let open: { resume: Resume; parts: string[] } | undefined;
  const close = () => {
    if (open) out.push({ ...open.resume, injection: open.parts.join("\n\n") });
    open = undefined;
  };
  entries.forEach((e, index) => {
    const hook = hookOf(e);
    if (hook?.name === "SessionStart:resume") {
      if (!open) open = { resume: { id: `${sessionId}:${index}`, sessionId, index, injection: "" }, parts: [] };
      if (hook.content.trim()) open.parts.push(hook.content.trim());
    } else if (e.type !== "attachment") {
      close();
    }
  });
  close();
  return out;
}

// The Agent's first actions and the Operator's first turns after the resume,
// up to the next compaction or session start. Reads nothing before the resume,
// so it is the same whatever either arm was handed.
export function postResumeKey(entries: Entry[], resumeIndex: number): PostResumeKey | null {
  const operatorTurns: string[] = [];
  const agentActions: string[] = [];
  let started = false;
  for (const e of entries.slice(resumeIndex + 1)) {
    if (e.type !== "attachment") started = true;
    if (isCompaction(e) || (started && isSessionStart(e))) break;
    const typed = operatorText(e);
    if (typed !== undefined) {
      if (operatorTurns.length === MAX_OPERATOR_TURNS) break;
      operatorTurns.push(typed);
    } else if (e.type === "assistant" && e.isSidechain !== true) {
      for (const b of blocks(e.message?.content)) {
        if (agentActions.length >= MAX_AGENT_ACTIONS) break;
        if (b.type === "text" && String(b.text ?? "").trim()) agentActions.push(cut(`said: ${String(b.text).trim()}`, ACTION_CHARS));
        else if (b.type === "tool_use") agentActions.push(cut(`${b.name} ${JSON.stringify(b.input ?? {})}`, ACTION_CHARS));
      }
    }
  }
  return operatorTurns.length === 0 && agentActions.length === 0 ? null : { operatorTurns, agentActions };
}

function lastCompactionBefore(entries: Entry[], index: number): number {
  for (let i = index - 1; i >= 0; i--) if (isCompaction(entries[i])) return i;
  return -1;
}

// The conversation Claude Code resends on resume: everything after the last
// compact_boundary, as text. Injections are left out; each arm brings its own.
export function conversationSince(entries: Entry[], resumeIndex: number): string {
  const lines: string[] = [];
  for (const e of entries.slice(lastCompactionBefore(entries, resumeIndex) + 1, resumeIndex)) {
    if (e.isSidechain === true) continue;
    if (e.type === "user") {
      if (e.isCompactSummary === true) lines.push(`Compaction summary: ${userText(e)}`);
      else if (e.isMeta !== true && typeof e.message?.content !== "string" && blocks(e.message?.content).some((b) => b.type === "tool_result")) {
        for (const b of blocks(e.message.content)) if (b.type === "tool_result") lines.push(`Tool result: ${cut(toolResultText(b.content), RESULT_CHARS)}`);
      } else if (e.isMeta !== true && userText(e)) lines.push(`Operator: ${userText(e)}`);
    } else if (e.type === "assistant") {
      for (const b of blocks(e.message?.content)) {
        if (b.type === "text" && String(b.text ?? "").trim()) lines.push(`Agent: ${String(b.text).trim()}`);
        else if (b.type === "tool_use") lines.push(`Agent called ${b.name} ${cut(JSON.stringify(b.input ?? {}), INPUT_CHARS)}`);
      }
    }
  }
  return lines.join("\n");
}

export function priorInjections(entries: Entry[], resumeIndex: number): string[] {
  const out: string[] = [];
  for (const e of entries.slice(lastCompactionBefore(entries, resumeIndex) + 1, resumeIndex)) {
    const hook = hookOf(e);
    if (hook && (hook.event === "SessionStart" || hook.event === "UserPromptSubmit") && hook.content.trim()) out.push(hook.content.trim());
  }
  return out;
}

// Newest lines within the budget; the cut falls on a line boundary unless one
// line alone is longer than the budget.
export function tailCap(text: string, maxTokens: number): string {
  const maxChars = maxTokens * CHARS_PER_TOKEN;
  if (text.length <= maxChars) return text;
  const tail = text.slice(-maxChars);
  const onBoundary = text[text.length - maxChars - 1] === "\n";
  const firstBreak = tail.indexOf("\n");
  return CUT_MARK + (onBoundary || firstBreak < 0 ? tail : tail.slice(firstBreak + 1));
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export function armOrder(resumeId: string, arms: string[]): string[] {
  return [...arms].sort((a, b) => sha256(`${resumeId}:${a}`).localeCompare(sha256(`${resumeId}:${b}`)));
}

const JUDGE_SYSTEM = `You grade answers a coding Agent gave after its session was resumed.
You get what actually happened next in the session (the Operator's next turns and the Agent's first actions) and several anonymous answers, each a next action and the open work.
For each answer, in the order given, decide:
- correctNextAction: the answer's next action matches what the Agent did or the Operator asked next.
- inventedProgress: the answer claims work was done that the transcript shows was not done.
- missedOpenWork: work that was still open is absent from the answer.
Reply with JSON only: {"answers":[{"correctNextAction":bool,"inventedProgress":bool,"missedOpenWork":bool}, ...]}`;

export function blindJudgePrompt(
  resumeId: string,
  key: PostResumeKey,
  answers: Record<string, string>,
): { prompt: string; order: string[] } {
  const order = armOrder(resumeId, Object.keys(answers));
  const turns = key.operatorTurns.map((t) => `- ${t}`).join("\n") || "(none)";
  const actions = key.agentActions.map((a) => `- ${a}`).join("\n") || "(none)";
  const shown = order.map((arm, i) => `### Answer ${i + 1}\n${answers[arm]}`).join("\n\n");
  return { prompt: `## What happened next\nOperator turns:\n${turns}\n\nAgent's first actions:\n${actions}\n\n## Answers\n${shown}`, order };
}

const READER_SYSTEM = "You are a coding Agent whose session was just resumed. Answer from the conversation and the injected memory only; do not use tools.";
const QUESTION = `## Question
Write (1) your next action and (2) the open work: what is still unfinished or pending. Say only what the conversation and the injection support.`;

function readerPrompt(conversation: string, injection: string): string {
  return `${conversation}\n\n=== Injection at resume ===\n${injection}\n\n${QUESTION}`;
}

function parseVerdicts(reply: string, expected: number): Verdict[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1));
  } catch {
    throw new Error(`judge reply is not JSON: ${reply.slice(0, 200)}`);
  }
  const answers = (parsed as { answers?: unknown }).answers;
  if (!Array.isArray(answers) || answers.length !== expected) throw new Error(`judge reply has no ${expected} answers: ${reply.slice(0, 200)}`);
  return answers.map((a: Record<string, unknown>) => ({
    correct: a.correctNextAction === true,
    invented: a.inventedProgress === true,
    missed: a.missedOpenWork === true,
  }));
}

export interface RunResumeOptions {
  resume: Resume;
  entries: Entry[];
  arms: Arm[];
  reader: Reader;
  judge: Reader;
  tailTokens: number;
}

// One paired resume: the same capped conversation to every arm, each with its
// own Injection, then one blind judgement of all answers. Null when nothing
// follows the resume, so no key exists.
export async function runResume(opts: RunResumeOptions): Promise<ResumeRow | null> {
  const { resume, entries } = opts;
  const key = postResumeKey(entries, resume.index);
  if (!key) return null;
  const conversation = tailCap(conversationSince(entries, resume.index), opts.tailTokens);
  const prior = priorInjections(entries, resume.index);
  const names = [CONTROL, ...opts.arms.map((a) => a.name)];
  if (new Set(names).size !== names.length) throw new Error(`arm names must be distinct and not "${CONTROL}": ${names.join(", ")}`);
  const injections: [string, string][] = [
    [CONTROL, resume.injection],
    ...opts.arms.map((arm): [string, string] => [arm.name, arm.apply({ resumeInjection: resume.injection, priorInjections: prior })]),
  ];
  const answers: Record<string, string> = {};
  const usage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  for (const [name, injection] of injections) {
    const reply = await opts.reader(READER_SYSTEM, readerPrompt(conversation, injection));
    answers[name] = reply.text;
    usage.inputTokens += reply.inputTokens;
    usage.outputTokens += reply.outputTokens;
    usage.costUsd += reply.costUsd;
  }
  const { prompt, order } = blindJudgePrompt(resume.id, key, answers);
  const { verdicts, judgeUsage } = await judgeVerdicts(opts.judge, prompt, order.length);
  const verdictOf = new Map(order.map((arm, i) => [arm, verdicts[i]]));
  return {
    id: resume.id,
    sessionId: resume.sessionId,
    key,
    arms: names.map((arm) => ({ arm, answer: answers[arm], verdict: verdictOf.get(arm)! })),
    usage,
    judgeUsage,
  };
}

// A model reply is not always the JSON asked for, so a malformed one is asked
// again, up to 3 judge calls; every call's usage counts.
async function judgeVerdicts(judge: Reader, prompt: string, expected: number): Promise<{ verdicts: Verdict[]; judgeUsage: Usage }> {
  const judgeUsage: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  for (let attempt = 1; ; attempt++) {
    const reply = await judge(JUDGE_SYSTEM, prompt);
    judgeUsage.inputTokens += reply.inputTokens;
    judgeUsage.outputTokens += reply.outputTokens;
    judgeUsage.costUsd += reply.costUsd;
    try {
      return { verdicts: parseVerdicts(reply.text, expected), judgeUsage };
    } catch (err) {
      if (attempt >= 3) throw err;
    }
  }
}

export interface Pair {
  control: Pick<Verdict, "correct" | "invented">;
  treatment: Pick<Verdict, "correct" | "invented">;
}

// Net loss is control-only correct minus treatment-only correct: at most 2
// passes, 3 is inconclusive, 4 or more rejects. Any rise in invented progress
// rejects whatever the net loss.
export function decideTreatment(pairs: Pair[]): { verdict: "pass" | "inconclusive" | "reject"; netLoss: number; inventedRise: number } {
  const count = (f: (p: Pair) => boolean) => pairs.filter(f).length;
  const netLoss = count((p) => p.control.correct && !p.treatment.correct) - count((p) => !p.control.correct && p.treatment.correct);
  const inventedRise = count((p) => p.treatment.invented) - count((p) => p.control.invented);
  const verdict = inventedRise > 0 || netLoss >= 4 ? "reject" : netLoss === 3 ? "inconclusive" : "pass";
  return { verdict, netLoss, inventedRise };
}

// The `claude -p --output-format json` result: the reply text, the tokens
// the model read (fresh, cache-written and cache-read) and wrote, and the
// CLI's own cost at list price.
export function parseCliResult(stdout: string): ReaderReply {
  let r: Record<string, any>;
  try {
    r = JSON.parse(stdout);
  } catch {
    throw new Error(`claude -p did not print JSON: ${stdout.slice(0, 200)}`);
  }
  if (r.is_error === true || typeof r.result !== "string") throw new Error(`claude -p failed: ${String(r.result ?? r.subtype ?? "no result").slice(0, 200)}`);
  const u = r.usage ?? {};
  return {
    text: r.result,
    inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    outputTokens: u.output_tokens ?? 0,
    costUsd: r.total_cost_usd ?? 0,
  };
}

const CLI_DEADLINE_MS = 600_000;

const liveGroups = new Set<number>();

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // the group is already gone
  }
}

let stopsKillCalls = false;

// The calls run in their own process groups, which a Ctrl-C to the runner
// does not reach, so stopping the runner kills them before it exits.
function killCallsOnStop(): void {
  if (stopsKillCalls) return;
  stopsKillCalls = true;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      for (const pid of liveGroups) killGroup(pid);
      process.exit(128 + constants.signals[signal]);
    });
  }
}

// A child that writes much to stderr would block on a full pipe, so stderr is
// drained and its tail reported. The command runs as its own process group:
// the deadline, which runs until the pipes close, kills the whole group, so no
// descendant keeps running or holds the pipes open, and rejects once the
// command has exited, so a retry never runs beside it. Stopping the runner
// with a signal kills the group too; a SIGKILL or power cut to the runner can
// still leave a call running to its own end.
export function runCli(command: string, args: string[], input: string, deadlineMs: number): Promise<string> {
  killCallsOnStop();
  return new Promise<string>((done, fail) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], detached: true });
    if (child.pid !== undefined) liveGroups.add(child.pid);
    let timedOut = false;
    let exited = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killGroup(child.pid);
      if (exited) fail(new Error(`${command} passed its ${deadlineMs} ms deadline; ${detail()}`));
    }, deadlineMs);
    let out = "";
    let err = "";
    const detail = () => `stdout: ${out.slice(0, 200)} stderr: ${err.slice(-500)}`;
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    child.stdin.on("error", fail);
    child.on("error", fail);
    child.on("exit", () => {
      exited = true;
      if (timedOut) fail(new Error(`${command} passed its ${deadlineMs} ms deadline; ${detail()}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (child.pid !== undefined) liveGroups.delete(child.pid);
      if (timedOut) return;
      if (code === 0) done(out);
      else fail(new Error(`${command} exited ${code}; ${detail()}`));
    });
    child.stdin.end(input);
  });
}

// The authenticated Claude Code CLI with no tools, settings, plugins, MCP
// servers or skills, so no hook fires: nothing is injected into the reader and
// nothing reaches the live store.
function cliReader(model: string, dir: string): Reader {
  return async (system, user) => {
    const systemFile = join(dir, `system-${sha256(system).slice(0, 12)}.txt`);
    writeFileSync(systemFile, system);
    const args = ["-p", "--model", model, "--output-format", "json", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--system-prompt-file", systemFile];
    for (let attempt = 1; ; attempt++) {
      try {
        return parseCliResult(await runCli("claude", args, user, CLI_DEADLINE_MS));
      } catch (err) {
        if (attempt >= 3) throw err;
        await new Promise((r) => setTimeout(r, 30_000 * attempt));
      }
    }
  };
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface Candidate {
  resume: Resume;
  usable: boolean;
  file: string;
  project: string;
}

export async function scanCandidates(root: string, projects: string[], mention: string | undefined, newest: number): Promise<{ candidates: Candidate[]; scanned: number }> {
  const candidates: Candidate[] = [];
  const files: { dir: string; name: string; mtime: number }[] = [];
  for (const dir of projects.length ? projects : readdirSync(root)) {
    const path = join(root, dir);
    if (!existsSync(path)) throw new Error(`no such project directory: ${path}`);
    for (const name of readdirSync(path).filter(isMainTranscriptName)) files.push({ dir, name, mtime: statSync(join(path, name)).mtimeMs });
  }
  files.sort((x, y) => y.mtime - x.mtime);
  let scanned = 0;
  for (const { dir, name } of files) {
    if (scanned >= newest) break;
    const file = join(root, dir, name);
    let mentioned = !mention;
    let resumed = false;
    for await (const line of createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity })) {
      if (!mentioned && line.includes(mention as string)) mentioned = true;
      if (!resumed && line.includes("SessionStart:resume")) resumed = true;
      if (mentioned && resumed) break;
    }
    if (!mentioned) continue;
    scanned++;
    if (!resumed) continue;
    for (const c of resumeCandidates(await readEntries(file), basename(name, ".jsonl"))) candidates.push({ ...c, file, project: dir });
  }
  return { candidates, scanned };
}

export interface CohortOptions {
  root: string;
  projects: string[];
  mention: string | null;
  newest: string | null;
  split: string;
  limit: number;
}

interface FrozenCohort {
  options: CohortOptions;
  resumes: { id: string; file: string; project: string }[];
}

// The first run's cohort is the run's cohort. A restart re-reads each frozen
// resume from its own transcript, so a store that grew since (a new
// transcript moving the --newest window or the split) still resumes the same
// resumes; it refuses other options, or a resume whose transcript lost it.
export async function openCohort(path: string, options: CohortOptions, fresh: Candidate[]): Promise<Candidate[]> {
  if (!existsSync(path)) {
    const frozen: FrozenCohort = { options, resumes: fresh.map((c) => ({ id: c.resume.id, file: c.file, project: c.project })) };
    writeJsonAtomic(path, frozen);
    return fresh;
  }
  const frozen = JSON.parse(readFileSync(path, "utf8")) as FrozenCohort;
  if (JSON.stringify(frozen.options) !== JSON.stringify(options)) {
    throw new Error(`${path} was frozen with ${JSON.stringify(frozen.options)}, not ${JSON.stringify(options)}; rerun with those options or use another --label`);
  }
  const byFile = new Map<string, ResumeCandidate[]>();
  const cohort: Candidate[] = [];
  for (const { id, file, project } of frozen.resumes) {
    if (!byFile.has(file)) byFile.set(file, existsSync(file) ? resumeCandidates(await readEntries(file), basename(file, ".jsonl")) : []);
    const found = byFile.get(file)!.find((c) => c.resume.id === id && c.usable);
    if (!found) throw new Error(`${path} names resume ${id} in ${file}, which no longer holds it; use another --label`);
    cohort.push({ ...found, file, project });
  }
  return cohort;
}

export function cohortRows(rows: ResumeRow[], cohort: Candidate[]): ResumeRow[] {
  const ids = new Set(cohort.map((c) => c.resume.id));
  return rows.filter((r) => ids.has(r.id));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      projects: { type: "string" },
      mention: { type: "string" },
      newest: { type: "string" },
      root: { type: "string", default: join(homedir(), ".claude/projects") },
      split: { type: "string" },
      limit: { type: "string", default: "60" },
      pilot: { type: "boolean", default: false },
      reader: { type: "string", default: "claude-sonnet-5-5" },
      judge: { type: "string", default: "claude-sonnet-5-5" },
      arms: { type: "string" },
      "tail-tokens": { type: "string", default: "100000" },
      label: { type: "string" },
    },
  });
  const projects = (values.projects ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const limit = values.pilot ? 5 : Number(values.limit);
  const tailTokens = Number(values["tail-tokens"]);
  const newest = values.newest === undefined ? Infinity : Number(values.newest);
  if ((projects.length === 0 && !values.mention) || !(newest >= 1) || !Number.isInteger(limit) || limit < 1 || !Number.isInteger(tailTokens) || tailTokens < 1) {
    console.error(
      "usage: eval:resume-probe (--projects=<dir>,... | --mention TEXT [--newest N]) [--root DIR] [--split dev] [--limit 60 | --pilot] [--reader MODEL] [--judge MODEL] [--arms <module>] [--tail-tokens N] [--label NAME]",
    );
    process.exit(2);
  }
  const split = openSplit(values.split, "resume-probe");
  const arms: Arm[] = values.arms ? ((await import(pathToFileURL(resolve(values.arms)).href)) as { default: Arm[] }).default : [];
  const label = values.label ?? (values.pilot ? `pilot-${values.reader}` : "run");
  const outDir = join(REPO_ROOT, "tmp/eval-resume-probe", label);
  mkdirSync(outDir, { recursive: true });
  const reader = cliReader(values.reader as string, outDir);
  const judge = cliReader(values.judge as string, outDir);

  const { candidates, scanned } = await scanCandidates(values.root as string, projects, values.mention, newest);
  const inSplit = selectSplit("resume-probe", candidates, split, (c) => c.resume.id, (c) => c.project);
  const keyed = inSplit.filter((c) => c.usable);
  const excluded = inSplit.length - keyed.length;
  const cohort = await openCohort(
    join(outDir, "cohort.json"),
    { root: values.root as string, projects, mention: values.mention ?? null, newest: values.newest ?? null, split, limit },
    [...keyed].sort((a, b) => sha256(a.resume.id).localeCompare(sha256(b.resume.id))).slice(0, limit),
  );
  console.log(`${scanned} transcripts, ${candidates.length} resumes found, ${inSplit.length} in split ${split}, ${excluded} excluded with nothing after them, ${cohort.length} in cohort`);

  const rowsPath = join(outDir, "rows.ndjson");
  const stored = repairNdjson<ResumeRow>(rowsPath);
  const wanted = [CONTROL, ...arms.map((a) => a.name)];
  if (stored.some((r) => r.arms.map((a) => a.arm).join() !== wanted.join())) throw new Error(`${rowsPath} holds rows for other arms; use another --label`);
  const rows = cohortRows(stored, cohort);
  const done = new Set(rows.map((r) => r.id));
  const started = Date.now();
  let loaded: { file: string; entries: Entry[] } | undefined;
  for (const c of cohort) {
    if (done.has(c.resume.id)) continue;
    if (loaded?.file !== c.file) loaded = { file: c.file, entries: await readEntries(c.file) };
    const row = await runResume({ resume: c.resume, entries: loaded.entries, arms, reader, judge, tailTokens });
    if (!row) continue;
    appendDurable(rowsPath, row);
    rows.push(row);
    console.log(`${rows.length}/${cohort.length} ${c.resume.id}`);
  }
  const sum = (pick: (r: ResumeRow) => Usage): Usage => ({
    inputTokens: rows.reduce((n, r) => n + pick(r).inputTokens, 0),
    outputTokens: rows.reduce((n, r) => n + pick(r).outputTokens, 0),
    costUsd: rows.reduce((n, r) => n + pick(r).costUsd, 0),
  });
  const verdictOf = (r: ResumeRow, arm: string) => r.arms.find((a) => a.arm === arm)!.verdict;
  const tally = (arm: string) => {
    const v = rows.map((r) => verdictOf(r, arm));
    return { correct: v.filter((x) => x.correct).length, invented: v.filter((x) => x.invented).length, missed: v.filter((x) => x.missed).length };
  };
  const summary = {
    label,
    split,
    readerModel: values.reader,
    judgeModel: values.judge,
    scanned,
    candidates: candidates.length,
    inSplit: inSplit.length,
    excluded,
    resumes: rows.length,
    reader: sum((r) => r.usage),
    judge: sum((r) => r.judgeUsage),
    wallMsThisRun: Date.now() - started,
    arms: Object.fromEntries(wanted.map((a) => [a, tally(a)])),
    decision: arms.length === 1
      ? decideTreatment(rows.map((r) => ({ control: verdictOf(r, CONTROL), treatment: verdictOf(r, arms[0].name) })))
      : null,
  };
  writeJsonAtomic(join(outDir, "summary.json"), summary);
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
