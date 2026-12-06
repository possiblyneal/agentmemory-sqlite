import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isAwaitingCompression } from "../../src/functions/compress-synthetic.js";
import type { CompressedObservation } from "../../src/types.js";
import { deriveAnswerKey, keyedSubset } from "./replay-answer-key.js";
import { isTersePrompt } from "../../src/utils/terse-prompt.js";
import { isBelowWordFloor } from "../../src/functions/prompt-context.js";
import { pairProbesWithRecords } from "./replay-pairing.js";
import {
  scoreSession,
  summarizeReplay,
  worstCases,
  DEFAULT_ATYPICAL_PROJECTS,
  type Probe,
  type ItemKind,
  type ProbeItem,
  type ProbeKind,
  type ReplaySummary,
  type SessionScore,
} from "./replay-score.js";
import {
  relativeToCwd,
  type ReplaySession,
} from "./replay-transcript.js";
import { daemonCall } from "./daemon-http.js";
import { ingestExternal } from "./replay-external.js";
import { itemsBefore, parseExternalArm, type ExternalCorpus, type ExternalSource } from "./external-text.js";
import { assertReviewed, readReviewedIds } from "./rule-approval.js";
import { appendDurable, readNdjson, startNdjson, writeFileAtomic, writeJsonAtomic } from "./durable.js";
import { MANIFEST, openSavePass, saveCheckpoint, writeManifest, type Checkpoint, type SavePass } from "./replay-checkpoints.js";
import { selectionOf } from "./replay-selection.js";
import { loadSessions, type Loaded } from "./replay-load.js";
import { DECISION_KEY_PATH, DECISION_VERDICTS_PATH, providerComplete } from "./decision-llm.js";
import { attributeDecision, readSummaryDecisions } from "./decision-attribution.js";
import { detectRules } from "./correction-key.js";
import { keyedSessionIds, readDecisionKey, unreachableOrigins, unreachableWarning, type DecisionKey } from "./decision-key.js";
import { createJudge, decisionOutcomes, openVerdictCache, type Judge } from "./decision-judge.js";
import { hookPayloads, hookSteps, runHookSteps, summarizeCounts, summarizeOutcome } from "./replay-hooks.js";
import { deriveFactsAndGraph } from "./replay-derived.js";
import { defaultUnlessShellSet, shellEnv, startSandbox, type EmbeddingMode } from "./sandbox.js";
import { startHindsight } from "./hindsight.js";
import { openSplit, selectSplit, type Split } from "./split.js";
import { composeQuery, isQueryArm, QUERY_ARMS, type QueryArmOptions } from "./replay-query-arm.js";
import { parseMaintenance, type MaintenancePass } from "./replay-maintenance.js";
import { readStartupArchive, startupInputFingerprint, type StartupArchive } from "./startup-archive.js";

const REPO_TMP = resolve(dirname(fileURLToPath(import.meta.url)), "../../tmp");
const SEARCH_LIMIT = 5;
const DRAIN_POLL_MS = 500;
const DRAIN_STALL_MS = 15 * 60_000;
const SUMMARIZE_TIMEOUT_MS = 60 * 60_000;
const MAINTENANCE_TIMEOUT_MS = 30 * 60_000;

type BackendName = "agentmemory" | "hindsight";

interface Options {
  backend: BackendName;
  hindsightPort: number;
  projects: string[];
  cap: number;
  minTurns: number;
  maxPrompts: number;
  instance: number;
  embeddings: EmbeddingMode;
  llm: boolean;
  llmSummary: boolean;
  derived: boolean;
  root: string;
  out: string;
  split: Split;
  keyedOnly: boolean;
  decisionKey: boolean;
  startupOnly?: boolean;
  cachedDecisions?: boolean;
  keyPath?: string;
  rulesArm: "none" | "corrections" | "approved";
  approvedRules?: ReadonlySet<string>;
  reviewedRules?: ReadonlySet<string>;
  attribute: boolean;
  saveCheckpoints: boolean;
  resume: boolean;
  fromCheckpoints?: string;
  maintenance?: MaintenancePass;
  atypical: string[];
  queryArm: QueryArmOptions;
  externalCorpus?: ExternalCorpus;
  externalArm: string;
}

function parseOptions(): Options {
  const { values } = parseArgs({
    options: {
      backend: { type: "string", default: "agentmemory" },
      "hindsight-port": { type: "string", default: "18888" },
      projects: { type: "string" },
      cap: { type: "string", default: "40" },
      "min-turns": { type: "string", default: "2" },
      "max-prompts": { type: "string", default: "40" },
      instance: { type: "string", default: "9" },
      embeddings: { type: "string" },
      llm: { type: "boolean", default: false },
      "llm-summary": { type: "boolean", default: false },
      derived: { type: "boolean", default: false },
      root: { type: "string", default: join(homedir(), ".claude/projects") },
      out: { type: "string", default: join(REPO_TMP, "eval-replay") },
      split: { type: "string" },
      "keyed-only": { type: "boolean", default: false },
      "decision-key": { type: "boolean", default: false },
      "startup-only": { type: "boolean", default: false },
      "cached-decisions": { type: "boolean", default: false },
      key: { type: "string" },
      "rules-arm": { type: "string", default: "none" },
      "approved-rules": { type: "string" },
      attribute: { type: "boolean", default: false },
      "save-checkpoints": { type: "boolean", default: false },
      resume: { type: "boolean", default: false },
      "from-checkpoints": { type: "string" },
      maintenance: { type: "string" },
      "query-arm": { type: "string", default: "control" },
      "external-corpus": { type: "string" },
      "external-arm": { type: "string", default: "none" },
      "reply-chars": { type: "string", default: "1000" },
      "reply-scale": { type: "string", default: "0" },
      "terse-only": { type: "boolean", default: false },
      atypical: { type: "string", default: DEFAULT_ATYPICAL_PROJECTS.join(",") },
    },
  });
  const rulesArm = values["rules-arm"];
  if (rulesArm !== "none" && rulesArm !== "corrections" && rulesArm !== "approved") {
    console.error(`--rules-arm must be none, corrections or approved, got: ${rulesArm}`);
    process.exit(2);
  }
  if ((rulesArm === "approved") !== Boolean(values["approved-rules"])) {
    console.error("--rules-arm approved needs --approved-rules <file>, and --approved-rules needs that arm");
    process.exit(2);
  }
  if (rulesArm !== "none" && !values["from-checkpoints"]) {
    console.error("--rules-arm writes Rules into restored checkpoints; pass --from-checkpoints");
    process.exit(2);
  }
  const positive = (name: string, raw: string, min = 1): number => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) {
      console.error(`--${name} must be an integer >= ${min}, got: ${raw}`);
      process.exit(2);
    }
    return n;
  };
  const projects = (values.projects ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (projects.length === 0) {
    console.error("--projects is required: comma-separated directory names under ~/.claude/projects");
    process.exit(2);
  }
  // The worst-cases file quotes private transcripts, so output never leaves tmp/.
  const out = resolve(values.out as string);
  if (relative(REPO_TMP, out).startsWith("..")) {
    console.error(`--out must be under ${REPO_TMP}, got: ${out}`);
    process.exit(2);
  }
  const embeddings = values.embeddings ?? (values["startup-only"] ? "none" : "local");
  if (embeddings !== "local" && embeddings !== "none") {
    console.error(`--embeddings must be local or none, got: ${embeddings}`);
    process.exit(2);
  }
  if (values.backend !== "agentmemory" && values.backend !== "hindsight") {
    console.error(`--backend must be agentmemory or hindsight, got: ${values.backend}`);
    process.exit(2);
  }
  // Hindsight extracts its memories with the LLM, so it always runs with one.
  const llmSummary = values["llm-summary"] === true;
  if (llmSummary && (values.llm || values.backend === "hindsight")) {
    console.error("--llm-summary is the Summary-only alternative to --llm and does not apply to --backend hindsight; pass one");
    process.exit(2);
  }
  if (values.derived && !llmSummary) {
    console.error("--derived builds Semantic Facts and the graph on a --llm-summary save pass; pass --llm-summary");
    process.exit(2);
  }
  const llm = values.llm === true || llmSummary || values.backend === "hindsight";
  if (values.backend === "hindsight" && embeddings === "none") {
    console.error("--backend hindsight always embeds locally; drop --embeddings none");
    process.exit(2);
  }
  if (llm && !process.env.OPENAI_API_KEY) {
    console.error("--llm, --llm-summary and --backend hindsight need the OpenAI-compatible provider in the shell: OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL");
    process.exit(2);
  }
  if (values["save-checkpoints"] && values["from-checkpoints"]) {
    console.error("--save-checkpoints and --from-checkpoints are separate passes; pass one");
    process.exit(2);
  }
  if (values.resume && !values["save-checkpoints"] && !values["from-checkpoints"]) {
    console.error("--resume continues a save or probe pass; pass --save-checkpoints or --from-checkpoints");
    process.exit(2);
  }
  if ((values["save-checkpoints"] || values["from-checkpoints"]) && values.backend === "hindsight") {
    console.error("checkpoints copy agentmemory's SQLite store; drop --backend hindsight");
    process.exit(2);
  }
  if (values["from-checkpoints"] && (values.llm || llmSummary)) {
    console.error("--from-checkpoints probes stores already compressed; drop --llm");
    process.exit(2);
  }
  if (values.maintenance && !values["from-checkpoints"]) {
    console.error("--maintenance runs on restored checkpoints; pass --from-checkpoints");
    process.exit(2);
  }
  const queryArm = values["query-arm"] as string;
  if (!isQueryArm(queryArm)) {
    console.error(`--query-arm must be one of ${QUERY_ARMS.join(", ")}, got: ${queryArm}`);
    process.exit(2);
  }
  if (queryArm !== "control" && values.backend === "hindsight") {
    console.error("--query-arm shapes agentmemory's prompt-context probe; drop --backend hindsight");
    process.exit(2);
  }
  const replyScale = Number(values["reply-scale"]);
  if (!Number.isFinite(replyScale) || replyScale < 0) {
    console.error(`--reply-scale must be a number >= 0, got: ${values["reply-scale"]}`);
    process.exit(2);
  }
  if (values["decision-key"] && (values.backend === "hindsight" || values["keyed-only"])) {
    console.error("--decision-key judges agentmemory's Injection text over every scored Session; drop --backend hindsight and --keyed-only");
    process.exit(2);
  }
  if (values["startup-only"] && (!values["from-checkpoints"] || embeddings !== "none" || values.attribute
    || values["rules-arm"] !== "none" || values.maintenance || values["external-corpus"] || queryArm !== "control")) {
    throw new Error("--startup-only needs unmodified BM25 archived checkpoints");
  }
  if (values["cached-decisions"] && !(values["decision-key"] && values["startup-only"])) {
    throw new Error("--cached-decisions needs --decision-key and --startup-only");
  }
  if (values["startup-only"] && values["decision-key"] && !values["cached-decisions"]) {
    throw new Error("startup-only decision scoring requires a frozen --cached-decisions file");
  }
  if (values.attribute && !(values["decision-key"] && values["from-checkpoints"])) {
    console.error("--attribute reads each origin Session's Summary from the restored checkpoint; pass --decision-key and --from-checkpoints");
    process.exit(2);
  }
  const externalArm = values["external-arm"] as string;
  try {
    parseExternalArm(externalArm);
  } catch (err) {
    console.error(errorMessage(err));
    process.exit(2);
  }
  if ((externalArm !== "none" || values["external-corpus"]) && !values["from-checkpoints"]) {
    console.error("--external-arm and --external-corpus ingest into restored checkpoints; pass --from-checkpoints");
    process.exit(2);
  }
  if (externalArm !== "none" && !values["external-corpus"]) {
    console.error("--external-arm needs --external-corpus FILE (eval:external-corpus builds it)");
    process.exit(2);
  }
  const maintenance = values.maintenance ? parseMaintenance(values.maintenance) : undefined;
  if (maintenance && "error" in maintenance) {
    console.error(maintenance.error);
    process.exit(2);
  }
  return {
    backend: values.backend,
    hindsightPort: positive("hindsight-port", values["hindsight-port"] as string),
    projects,
    cap: positive("cap", values.cap as string),
    minTurns: positive("min-turns", values["min-turns"] as string),
    maxPrompts: positive("max-prompts", values["max-prompts"] as string),
    instance: positive("instance", values.instance as string),
    embeddings,
    llm,
    llmSummary,
    derived: values.derived === true,
    root: resolve(values.root as string),
    out,
    split: openSplit(values.split, "replay"),
    keyedOnly: values["keyed-only"] === true,
    decisionKey: values["decision-key"] === true,
    ...(values["startup-only"] && { startupOnly: true }),
    ...(values["cached-decisions"] && { cachedDecisions: true }),
    keyPath: values.key ? resolve(values.key) : undefined,
    rulesArm,
    ...(values["approved-rules"] && {
      approvedRules: readApprovedRules(resolve(values["approved-rules"])),
      reviewedRules: readReviewedIds(resolve(values["approved-rules"])),
    }),
    attribute: values.attribute === true,
    saveCheckpoints: values["save-checkpoints"] === true,
    resume: values.resume === true,
    fromCheckpoints: values["from-checkpoints"] ? resolve(values["from-checkpoints"]) : undefined,
    maintenance,
    atypical: (values.atypical as string).split(",").map((p) => p.trim()).filter(Boolean),
    externalArm,
    externalCorpus: values["external-corpus"]
      ? (JSON.parse(readFileSync(resolve(values["external-corpus"]), "utf8")) as ExternalCorpus)
      : undefined,
    queryArm: {
      arm: queryArm,
      chars: positive("reply-chars", values["reply-chars"] as string, 0),
      scale: replyScale,
      terseOnly: values["terse-only"] === true,
    },
  };
}

interface DecisionScoring {
  key: DecisionKey;
  judge: Judge;
  startupOnly?: boolean;
}

function openDecisionScoring(opts: Options): DecisionScoring | undefined {
  if (!opts.decisionKey) return undefined;
  const cache = openVerdictCache(opts.keyPath ? `${opts.keyPath}.verdicts.ndjson` : DECISION_VERDICTS_PATH);
  const judge: Judge = opts.cachedDecisions
    ? {
      async delivers(decision, text) {
        if (!text.trim()) return false;
        const verdict = cache.get(decision.id, text);
        if (verdict === undefined) throw new Error("frozen cache lacks a startup decision judgment");
        return verdict;
      },
    }
    : createJudge(providerComplete(), cache);
  return { key: readDecisionKey(opts.keyPath ?? DECISION_KEY_PATH), judge, startupOnly: opts.startupOnly };
}

async function withDecisions(
  score: SessionScore,
  session: ReplaySession,
  ingested: ReplaySession[],
  probes: Probe[],
  scoring?: DecisionScoring,
): Promise<SessionScore> {
  if (!scoring) return score;
  const replayed = new Set(ingested.map((s) => s.id));
  return { ...score, decisions: await decisionOutcomes(session, scoring.key, probes, scoring.judge, replayed, scoring.startupOnly) };
}

async function withAttribution(score: SessionScore, key: DecisionKey, judge: Judge, sqlitePath: string): Promise<SessionScore> {
  const byId = new Map(key.decisions.map((d) => [d.id, d]));
  const decisions = await Promise.all(
    (score.decisions ?? []).map(async (outcome) => {
      const decision = byId.get(outcome.decisionId);
      if (!outcome.reachable || !decision) return outcome;
      return { ...outcome, where: await attributeDecision(decision, readSummaryDecisions(sqlitePath, decision.sessionId), judge) };
    }),
  );
  return { ...score, decisions };
}

const post = <T>(baseUrl: string, path: string, body: unknown) => daemonCall<T>(baseUrl, path, { body });
const get = <T>(baseUrl: string, path: string) => daemonCall<T>(baseUrl, path);

interface ObsRow {
  id: string;
  title?: string;
  subtitle?: string;
  narrative?: string;
  facts?: string[];
  files?: string[];
}

interface ItemRef {
  kind: ItemKind;
  id: string;
  files?: string[];
}

interface InjectionRecordRow {
  source: string;
  at: string;
  injected: ItemRef[];
}

// Lessons and Memories by id, which carry their own project and text.
type Extra = Map<string, { project?: string; text: string }>;

interface Resolver {
  observations: Map<string, { session: ReplaySession; row: ObsRow; external?: ExternalSource }>;
  sessions: Map<string, ReplaySession>;
}

function obsText(row: ObsRow): string {
  return [row.title, row.narrative, ...(row.facts ?? [])].filter(Boolean).join("\n");
}

function itemFor(ref: ItemRef, resolver: Resolver, extra: Extra): ProbeItem {
  const key = `${ref.kind}:${ref.id}`;
  const obs = resolver.observations.get(ref.id);
  if (obs) {
    const files = (obs.row.files ?? ref.files ?? []).flatMap((f) => relativeToCwd(f, obs.session.cwd) ?? []);
    return {
      ref: key,
      kind: ref.kind,
      sessionId: obs.session.id,
      project: obs.session.project,
      files,
      text: obsText(obs.row),
      ...(obs.external && { external: obs.external }),
    };
  }
  const session = resolver.sessions.get(ref.id);
  if (ref.kind === "summary" && session) {
    const files = (ref.files ?? []).flatMap((f) => relativeToCwd(f, session.cwd) ?? []);
    return { ref: key, kind: ref.kind, sessionId: session.id, project: session.project, files, text: session.userTurns[0]?.text ?? "" };
  }
  const known = extra.get(ref.id);
  return { ref: key, kind: ref.kind, project: known?.project, files: [], text: known?.text ?? "" };
}

// Lessons and Memories carry their own project and text; they are fetched
// once per Session that needs them, because import adds Lessons as it goes.
async function lessonsAndMemories(baseUrl: string): Promise<Extra> {
  const out: Extra = new Map();
  const lessons = await get<{ lessons?: Array<{ id: string; content: string; project?: string }> }>(baseUrl, "lessons?limit=1000").catch(() => null);
  for (const l of lessons?.body.lessons ?? []) out.set(l.id, { project: l.project, text: l.content });
  const memories = await get<{ memories?: Array<{ id: string; title?: string; content?: string; project?: string }> }>(baseUrl, "memories?limit=1000").catch(() => null);
  for (const m of memories?.body.memories ?? []) out.set(m.id, { project: m.project, text: [m.title, m.content].filter(Boolean).join("\n") });
  return out;
}

interface SearchRow {
  obsId?: string;
  id?: string;
  sessionId?: string;
}

function storeBytes(sqlitePath: string): number {
  return [sqlitePath, `${sqlitePath}-wal`].reduce((n, p) => n + (existsSync(p) ? statSync(p).size : 0), 0);
}

// Pages in use, not file size: a delete frees pages without shrinking the
// file, so a maintenance pass shows up here and not in storeBytes.
function liveStoreBytes(sqlitePath: string): number {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get()!)[0] as number;
    return (pragma("page_count") - pragma("freelist_count")) * pragma("page_size");
  } finally {
    db.close();
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function probeSession(
  baseUrl: string,
  session: ReplaySession,
  maxPrompts: number,
  resolver: Resolver,
  queryArm: QueryArmOptions,
  startupOnly = false,
): Promise<Probe[]> {
  const probes: Probe[] = [];
  const belowFloor = new Set<Probe>();
  const attempt = async (kind: ProbeKind, turn: number, run: () => Promise<Omit<Probe, "kind" | "turn">>) => {
    try {
      probes.push({ kind, turn, ...(await run()) });
    } catch (err) {
      console.warn(`  ${kind} probe failed at turn ${turn}: ${errorMessage(err)}`);
      probes.push({ kind, turn, latencyMs: 0, chars: 0, items: [], failed: true });
    }
  };
  const injection = (path: string, body: unknown) => async () => {
    const { body: res, ms } = await post<{ context?: string }>(baseUrl, path, body);
    return { latencyMs: ms, chars: res.context?.length ?? 0, items: [], text: res.context ?? "" };
  };

  await attempt("session-start", 0, injection("session/start", { sessionId: session.id, project: session.project, cwd: session.cwd }));
  if (startupOnly) {
    if (probes[0].failed) throw new Error("startup probe failed");
    return probes;
  }
  for (const [i, turn] of session.userTurns.slice(0, maxPrompts).entries()) {
    const arm = queryArm.terseOnly && !isTersePrompt(turn.text) ? "control" : queryArm.arm;
    const prompt = composeQuery(
      arm,
      { prompt: turn.text, reply: turn.precedingReply, prevPrompt: session.userTurns[i - 1]?.text ?? "" },
      queryArm.chars,
      queryArm.scale,
    );
    // `control` sends the reply as the prompt-submit hook does; an arm's own
    // query replaces it.
    const reply = arm === "control" && turn.precedingReply ? { reply: turn.precedingReply } : {};
    await attempt(
      "prompt-context",
      turn.turn,
      injection("prompt-context", { sessionId: session.id, prompt, project: session.project, ...reply }),
    );
    if (isBelowWordFloor(prompt, reply.reply)) belowFloor.add(probes[probes.length - 1]);
    await attempt("search", turn.turn, async () => {
      const { body, ms } = await post<{ results?: SearchRow[] }>(baseUrl, "smart-search", {
        query: turn.text,
        limit: SEARCH_LIMIT,
        project: session.project,
      });
      const items = (body.results ?? []).flatMap((r) => {
        const id = r.obsId ?? r.id;
        return id ? [itemFor({ kind: "observation", id }, resolver, new Map())] : [];
      });
      return { latencyMs: ms, chars: items.reduce((n, i) => n + i.text.length, 0), items };
    });
  }

  // The daemon records each Injection as it answers; read the records back
  // in order to learn exactly which Memories each probe delivered.
  await new Promise((r) => setTimeout(r, 100));
  const { body } = await get<{ injections?: InjectionRecordRow[] }>(baseUrl, `injections?sessionId=${encodeURIComponent(session.id)}`);
  const records = [...(body.injections ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  const extra = await lessonsAndMemories(baseUrl);
  for (const [probe, record] of pairProbesWithRecords(probes, records, belowFloor)) {
    probe.items = (record?.injected ?? []).map((ref) => itemFor(ref, resolver, extra));
  }
  return probes;
}

// Compression runs after /observe has answered, so an Observation is stored
// synthetic first, marked awaitingCompression, until its compression lands (a
// failed one degrades to the synthetic record).
async function compressionDrained(baseUrl: string, sessionId: string): Promise<void> {
  let pending = Infinity;
  let progressAt = Date.now();
  for (;;) {
    const { body } = await get<{ observations?: CompressedObservation[] }>(
      baseUrl,
      `observations?sessionId=${encodeURIComponent(sessionId)}`,
    );
    const now = (body.observations ?? []).filter(isAwaitingCompression).length;
    if (now === 0) return;
    if (now < pending) progressAt = Date.now();
    pending = now;
    if (Date.now() - progressAt > DRAIN_STALL_MS) {
      console.warn(`  ${pending} Observations still uncompressed after ${DRAIN_STALL_MS / 60_000} min without progress`);
      return;
    }
    await new Promise((r) => setTimeout(r, DRAIN_POLL_MS));
  }
}

// The live path: the hooks' Observations through /observe, then the Session
// Summary and the end of the Session, as Stop does once the Session idles.
// Summarize is awaited first, so the stop handler finds the Summary current
// and reuses it; the consolidation the stop fans out is not waited for.
async function ingestThroughHooks(baseUrl: string, session: ReplaySession): Promise<{ drainMs: number; summarized: boolean }> {
  for (const payload of hookPayloads(readFileSync(session.sourcePath!, "utf8"), session)) {
    await post(baseUrl, "observe", payload);
  }
  const t0 = Date.now();
  await compressionDrained(baseUrl, session.id);
  const drainMs = Date.now() - t0;
  // A long Session summarizes in several chunk calls plus a merge, which at
  // LLM concurrency 1 runs well past the default request timeout.
  const { body } = await daemonCall<{ success?: boolean }>(baseUrl, "summarize", {
    body: { sessionId: session.id },
    timeoutMs: SUMMARIZE_TIMEOUT_MS,
  });
  await post(baseUrl, "session/end", { sessionId: session.id });
  return { drainMs, summarized: body.success === true };
}

// --llm-summary: Observations arrive as the hooks send them and Compression
// stays synthetic, but the Session is summarized at every Stop, so the
// daemon's own fold logic decides between folding into the prior Summary and
// re-reading the Session, as it does live. The wait for pending compression
// is a no-op here but keeps the stop honest if the daemon compresses anyway.
async function ingestWithStops(
  baseUrl: string,
  session: ReplaySession,
): Promise<{ summarizeCalls: number; summarized: number; failed: number }> {
  const steps = hookSteps(readFileSync(session.sourcePath!, "utf8"), session);
  const counts = await runHookSteps(steps, {
    observe: async (payload) => {
      await post(baseUrl, "observe", payload);
    },
    drain: () => compressionDrained(baseUrl, session.id),
    summarize: async () => {
      const { body } = await daemonCall<{ success?: boolean; error?: string }>(baseUrl, "summarize", {
        body: { sessionId: session.id },
        timeoutMs: SUMMARIZE_TIMEOUT_MS,
      });
      return summarizeOutcome(body);
    },
  });
  await post(baseUrl, "session/end", { sessionId: session.id });
  return counts;
}

function llmProvider() {
  const base = process.env.OPENAI_BASE_URL;
  return {
    provider: "openai-compatible",
    model: process.env.OPENAI_MODEL ?? "provider default",
    baseUrlHost: base ? new URL(base).host : "api.openai.com",
    reasoningEffort: process.env.OPENAI_REASONING_EFFORT ?? null,
    maxConcurrency: process.env.AGENTMEMORY_LLM_MAX_CONCURRENCY ?? null,
    autoCompress: process.env.AGENTMEMORY_AUTO_COMPRESS === "true",
  };
}

interface FunctionMetric {
  functionId: string;
  totalCalls: number;
  successCount: number;
  failureCount: number;
  avgLatencyMs: number;
}

async function llmMetrics(baseUrl: string): Promise<Record<string, Omit<FunctionMetric, "functionId">>> {
  const { body } = await get<{ functionMetrics?: FunctionMetric[] }>(baseUrl, "health");
  return Object.fromEntries(
    (body.functionMetrics ?? [])
      .filter((m) => m.functionId === "mem::compress" || m.functionId === "mem::summarize")
      .map(({ functionId, totalCalls, successCount, failureCount, avgLatencyMs }) => [
        functionId,
        { totalCalls, successCount, failureCount, avgLatencyMs: Math.round(avgLatencyMs) },
      ]),
  );
}

function worstCasesMarkdown(scores: SessionScore[]): string {
  const cases = worstCases(scores);
  const lines = [
    "# Replay worst cases",
    "",
    "Quotes the Operator's own transcripts. Lives under tmp/ and is never committed.",
    "",
  ];
  for (const category of ["miss", "noise", "leak"] as const) {
    lines.push(`## ${category}`, "");
    cases
      .filter((c) => c.category === category)
      .forEach((c, i) => lines.push(`${i + 1}. Session ${c.sessionId}, turn ${c.turn}: ${c.detail.replace(/\s+/g, " ")}`));
    lines.push("");
  }
  return lines.join("\n");
}

// What the replay needs from a memory system: probe a Session against what
// it holds, then ingest that Session. Only agentmemory can checkpoint its store.
interface Backend {
  probe(session: ReplaySession, maxPrompts: number): Promise<Probe[]>;
  ingest(session: ReplaySession): Promise<string>;
  checkpoint?(dir: string, index: number, sessionId: string, ingested: ReplaySession[]): Promise<Checkpoint>;
  storeBytes(): Promise<number>;
  metrics(): Promise<Record<string, unknown> | undefined>;
  providers(): Record<string, unknown>;
  stop(): Promise<void>;
}

function agentmemoryProviders(opts: Options): Record<string, unknown> {
  return {
    backend: "agentmemory",
    embeddings: opts.embeddings === "none" ? "none" : (process.env.EMBEDDING_PROVIDER ?? "local"),
    embeddingModel: opts.embeddings === "none" ? null : (process.env.OPENAI_EMBEDDING_MODEL ?? null),
    embeddingDimensions: process.env.OPENAI_EMBEDDING_DIMENSIONS ?? null,
    rerank: process.env.RERANK_ENABLED ?? "off",
    llm: opts.llm ? llmProvider() : "none",
  };
}

const pct = (share: number | null): string => (share === null ? "-" : `${Math.round(share * 100)}%`);

function projectRows(byProject: ReplaySummary["byProject"], typical: ReplaySummary["typical"]): string {
  const row = (name: string, s: ReplaySummary): string =>
    `${name.padEnd(28)} ${String(s.sessions).padStart(4)} Sessions  injection ${pct(s.rightMoment.injection.share).padStart(4)}  either ${pct(s.rightMoment.either.share).padStart(4)}  used ${pct(s.rightContent.usedShare).padStart(4)}  leaks ${s.rightScope.leaks}`;
  return [
    ...Object.entries(byProject).map(([name, s]) => row(name, s)),
    row(`typical (not ${typical.excluded.join(",")})`, typical.summary),
  ].join("\n");
}

function writeRun(
  opts: Options,
  scores: SessionScore[],
  meta: { storeBytesStart: number; storeBytesEnd: number },
  providers: Record<string, unknown>,
  extra: { minutes: number } & Record<string, unknown>,
): void {
  const run = {
    date: new Date().toISOString(),
    options: { ...opts, root: undefined, out: undefined, queryArm: undefined },
    queryArm: opts.queryArm,
    providers,
    ...extra,
  };
  if (opts.startupOnly) {
    const all = scores.flatMap((score) => score.decisions ?? []);
    const reachable = all.filter((decision) => decision.reachable);
    const hit = reachable.filter((decision) => decision.sessionStart).length;
    const summary = {
      sessions: scores.length,
      failedProbes: scores.reduce((count, score) => count + score.failedProbes, 0),
      sessionStartChars: scores.reduce((count, score) => count + score.injectionChars, 0),
      ...(opts.decisionKey && { decisionRecall: {
        items: reachable.length,
        unreachable: all.length - reachable.length,
        sessionStart: { n: reachable.length, hit, share: reachable.length ? hit / reachable.length : null },
      } }),
    };
    writeJsonAtomic(join(opts.out, "summary.json"), { run, summary });
    console.log(JSON.stringify(summary));
    return;
  }
  const summary = summarizeReplay(scores, meta, opts.atypical);
  writeJsonAtomic(join(opts.out, "summary.json"), { run, summary });
  writeFileAtomic(join(opts.out, "worst-cases.md"), worstCasesMarkdown(scores));
  const { byProject, typical, ...pooled } = summary;
  console.log(JSON.stringify({ run: run.providers, minutes: run.minutes, summary: pooled }, null, 2));
  console.log(`\n${projectRows(byProject, typical)}`);
  console.log(`\nwrote ${opts.out}/{summary.json,scores.ndjson,worst-cases.md}`);
}

async function recordIngested(baseUrl: string, session: ReplaySession, resolver: Resolver): Promise<void> {
  const { body } = await get<{ observations?: ObsRow[] }>(baseUrl, `observations?sessionId=${encodeURIComponent(session.id)}`);
  for (const row of body.observations ?? []) resolver.observations.set(row.id, { session, row });
  resolver.sessions.set(session.id, session);
}

// The commits, pull requests and issues final before this Session started, in
// the arm's sources, ingested into its restored store ahead of the probes.
async function recordExternal(baseUrl: string, opts: Options, session: ReplaySession, resolver: Resolver): Promise<void> {
  if (!opts.externalCorpus) return;
  const items = itemsBefore(opts.externalCorpus, parseExternalArm(opts.externalArm), session.project, session.startedAt);
  if (items.length === 0) return;
  for (const row of await ingestExternal(baseUrl, items, session.cwd)) {
    const pseudo = { id: row.sessionId, cwd: session.cwd, project: row.project } as ReplaySession;
    resolver.observations.set(row.id, { session: pseudo, row: { ...row.row, files: row.files }, external: row.source });
  }
}

// Rules whose wording the session-start Injection carries.
function pinnedRules(opts: Options, session: ReplaySession, ingested: ReplaySession[], probes: Probe[]) {
  const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();
  const text = oneLine(probes.find((p) => p.kind === "session-start")?.text ?? "");
  const start = text.indexOf("## Rules");
  const end = text.indexOf(" ## ", start + 1);
  const pinned = armRules(opts, ingested.filter((s) => s.project === session.project).flatMap(detectRules))
    .filter((r) => text.includes(oneLine(r.text).slice(0, 80)))
    .map((r) => ({ sessionId: r.sessionId, turn: r.turn }));
  return { pinned, blockChars: start < 0 ? 0 : (end < 0 ? text.length : end) - start };
}

// `--approved-rules` is a JSON array of "<sessionId>:<turn>" the review kept.
function readApprovedRules(path: string): ReadonlySet<string> {
  const ids: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new Error(`${path} must be a JSON array of "<sessionId>:<turn>" strings`);
  return new Set(ids as string[]);
}

// The arm's rules among the detected ones; the approved arm refuses a rule its review never judged.
function armRules<R extends { sessionId: string; turn: number }>(opts: Options, rules: R[]): R[] {
  if (opts.rulesArm !== "approved") return rules;
  assertReviewed(rules, opts.reviewedRules ?? new Set());
  return rules.filter((r) => opts.approvedRules?.has(`${r.sessionId}:${r.turn}`) === true);
}

// The treatment: each correction the repo's cue detects in an earlier Session
// of this project, saved as a `type: "rule"` Memory in the order it was typed.
async function writeRules(opts: Options, baseUrl: string, session: ReplaySession, ingested: ReplaySession[]): Promise<number> {
  const rules = armRules(opts, ingested.filter((s) => s.project === session.project).flatMap(detectRules))
    .sort((a, b) => a.at.localeCompare(b.at));
  for (const rule of rules) await post(baseUrl, "remember", { content: rule.text, type: "rule", project: session.project });
  return rules.length;
}

async function probeCheckpoints(
  opts: Options,
  loaded: Loaded,
  scored: Set<string>,
  ndjson: string,
  decisions?: DecisionScoring,
  startup?: { archive: StartupArchive; digest: string; certify: () => Promise<void> },
): Promise<void> {
  defaultUnlessShellSet("AGENTMEMORY_INJECT_CONTEXT", "true");
  const dir = opts.fromCheckpoints!;
  const checkpoints = startup?.archive.checkpoints ?? JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Checkpoint[];
  // The save pass drew its own split; probing outside this pass's split would
  // score holdout Sessions without opening the holdout.
  const outside = checkpoints.filter((c) => !scored.has(c.sessionId));
  if (outside.length > 0) {
    throw new Error(`${outside.length} checkpoints are outside --split ${opts.split ?? "all"}; probe them with the split the save pass used`);
  }
  const byId = new Map(loaded.sessions.map((s) => [s.id, s]));
  const find = (id: string) => {
    const session = byId.get(id);
    if (!session) throw new Error(`checkpoint names Session ${id}, which --projects did not load`);
    return session;
  };
  // --resume keeps the Sessions an earlier probe pass of this --out finished.
  const scores: SessionScore[] = opts.resume ? readNdjson<SessionScore>(ndjson).rows : [];
  const probed = new Set(scores.map((s) => s.sessionId));
  const t0 = Date.now();
  // Live store bytes as seeded and after any maintenance pass: growth across
  // the replay, as a normal run reports it, not what probing adds.
  let bytesStart = 0;
  let bytesEnd = 0;
  let bytesBeforePass = 0;
  const pass = opts.maintenance;
  // Fail before any sandbox starts, not at the first checkpoint whose Sessions the review missed.
  if (opts.rulesArm === "approved") {
    for (const c of checkpoints) {
      const project = find(c.sessionId).project;
      assertReviewed(c.ingested.map(find).filter((s) => s.project === project).flatMap(detectRules), opts.reviewedRules ?? new Set());
    }
  }
  for (const [i, checkpoint] of checkpoints.entries()) {
    if (probed.has(checkpoint.sessionId)) continue;
    const session = find(checkpoint.sessionId);
    const ingested = checkpoint.ingested.map(find);
    const sandbox = await startSandbox({
      instance: opts.instance,
      embeddings: opts.embeddings,
      seed: join(dir, checkpoint.file),
      clockAt: startup?.archive.clockAt,
      offlineStartup: opts.startupOnly,
      config: pass?.eviction && { eviction: pass.eviction },
    });
    try {
      await sandbox.vectorsFilled();
      bytesBeforePass = liveStoreBytes(sandbox.sqlitePath);
      if (pass) {
        const { body } = await daemonCall(sandbox.baseUrl, pass.path, { body: {}, timeoutMs: MAINTENANCE_TIMEOUT_MS });
        console.log(`  ${pass.name}: ${JSON.stringify(body).slice(0, 300)}`);
      }
      bytesEnd = liveStoreBytes(sandbox.sqlitePath);
      if (bytesStart === 0) bytesStart = bytesEnd;
      const resolver: Resolver = { observations: new Map(), sessions: new Map() };
      if (!opts.startupOnly) for (const s of ingested) await recordIngested(sandbox.baseUrl, s, resolver);
      await recordExternal(sandbox.baseUrl, opts, session, resolver);
      const written = opts.rulesArm !== "none" ? await writeRules(opts, sandbox.baseUrl, session, ingested) : undefined;
      const probes = await probeSession(sandbox.baseUrl, session, opts.maxPrompts, resolver, opts.queryArm, opts.startupOnly);
      const rules = written === undefined ? {} : { rules: { written, ...pinnedRules(opts, session, ingested, probes) } };
      const base = {
        ...scoreSession(session, deriveAnswerKey(session, ingested), probes),
        ...rules,
        ...(opts.startupOnly ? { startupText: probes[0].text ?? "" } : await injectionGate(sandbox.baseUrl)),
      };
      const decided = await withDecisions(base, session, ingested, probes, decisions);
      const score = opts.attribute && decisions ? await withAttribution(decided, decisions.key, decisions.judge, sandbox.sqlitePath) : decided;
      scores.push(score);
      appendDurable(ndjson, score);
      console.log(
        `[${i + 1}/${checkpoints.length}] ${session.id.slice(0, 8)} turns=${score.turns} key=${score.outcomes.length} ` +
          `injected=${score.items.length} used=${score.items.filter((x) => x.used).length} ` +
          `hit=${score.outcomes.filter((o) => o.injected).length} total=${Math.round((Date.now() - t0) / 1000)}s`,
      );
    } finally {
      await sandbox.stop();
    }
  }
  await startup?.certify();
  writeRun(opts, scores, { storeBytesStart: bytesStart, storeBytesEnd: bytesEnd }, agentmemoryProviders(opts), {
    ...(startup && { startupCohortSha256: startup.digest }),
    selection: selectionOf(scored),
    checkpoints: dir,
    maintenance: pass && { pass: pass.name, lastCheckpointBytesBeforePass: bytesBeforePass },
    directories: loaded.perDirectory,
    projects: loaded.perProject,
    minutes: (Date.now() - t0) / 60_000,
  });
}

// The sandbox's Injection Gate counters since boot, one sandbox per checkpoint;
// absent when the gate is off.
async function injectionGate(baseUrl: string): Promise<Pick<SessionScore, "injectionGate">> {
  const { body } = await daemonCall<{ checks?: Array<{ name: string; message: string }> }>(baseUrl, "diagnostics", {
    body: { categories: ["injections"] },
  });
  const message = body.checks?.find((c) => c.name === "injection-gate")?.message ?? "";
  const counts = /(\d+) calls, (\d+) fallbacks/.exec(message);
  return counts ? { injectionGate: { calls: Number(counts[1]), fallbacks: Number(counts[2]) } } : {};
}

async function startAgentmemory(opts: Options, seed?: string): Promise<Backend> {
  // The Operator's live daemon injects; without this the sandbox's session
  // start writes no Injection record and delivers nothing to score.
  defaultUnlessShellSet("AGENTMEMORY_INJECT_CONTEXT", "true");
  if (opts.llm) defaultUnlessShellSet("AGENTMEMORY_AUTO_COMPRESS", "true");
  if (opts.llmSummary) process.env.AGENTMEMORY_AUTO_COMPRESS = "false";
  const sandbox = await startSandbox({ instance: opts.instance, embeddings: opts.embeddings, llm: opts.llm, compress: !opts.llmSummary, derived: opts.derived, seed });
  const resolver: Resolver = { observations: new Map(), sessions: new Map() };
  let drainMsTotal = 0;
  let summarizedSessions = 0;
  let ingestedSessions = 0;
  let summarizeCalls = 0;
  let failedSummarizeCalls = 0;
  let derivedIncomplete = 0;
  return {
    probe: (session, maxPrompts) => probeSession(sandbox.baseUrl, session, maxPrompts, resolver, opts.queryArm),
    async ingest(session) {
      let drain = "";
      ingestedSessions++;
      if (opts.llmSummary) {
        const counts = await ingestWithStops(sandbox.baseUrl, session);
        summarizeCalls += counts.summarizeCalls;
        failedSummarizeCalls += counts.failed;
        if (counts.summarized > 0) summarizedSessions++;
        drain = ` stops=${counts.summarizeCalls} summarized=${counts.summarized} failed=${counts.failed}`;
        if (opts.derived) {
          const derived = await deriveFactsAndGraph(sandbox.baseUrl, sandbox.sqlitePath, session.id, shellEnv().GRAPH_EXTRACTION_ENABLED === "true");
          if (derived.graph === "stalled" || !derived.consolidated) derivedIncomplete++;
          drain += ` graph=${derived.graph} consolidated=${derived.consolidated}`;
        }
      } else if (opts.llm) {
        const { drainMs, summarized } = await ingestThroughHooks(sandbox.baseUrl, session);
        drainMsTotal += drainMs;
        if (summarized) summarizedSessions++;
        drain = ` drain=${Math.round(drainMs / 1000)}s summary=${summarized}`;
      } else {
        await post(sandbox.baseUrl, "replay/import-jsonl", { path: session.sourcePath, project: session.project });
      }
      await recordIngested(sandbox.baseUrl, session, resolver);
      return drain;
    },
    checkpoint(dir, index, sessionId, ingested) {
      return saveCheckpoint(sandbox.sqlitePath, dir, index, sessionId, ingested);
    },
    storeBytes: async () => storeBytes(sandbox.sqlitePath),
    metrics: async () => {
      if (!opts.llm) return undefined;
      const llm = { ...(await llmMetrics(sandbox.baseUrl)), drainMinutes: drainMsTotal / 60_000, summarizedSessions };
      if (!opts.llmSummary) return llm;
      return { ...llm, ingestedSessions, summarizeCalls, failedSummarizeCalls, ...(opts.derived && { derivedIncomplete }), folds: summarizeCounts(readFileSync(sandbox.logPath, "utf8")) };
    },
    providers: () => agentmemoryProviders(opts),
    stop: () => sandbox.stop(),
  };
}

async function main(): Promise<void> {
  const opts = parseOptions();
  const decisions = openDecisionScoring(opts);
  const loaded = loadSessions({ ...opts, include: decisions && keyedSessionIds(decisions.key) });
  const { perDirectory, perProject } = loaded;
  // Every Session is imported whichever split runs, but only the split's
  // Sessions are probed, and probing agentmemory writes Session and Injection
  // rows, so its dev and holdout stores differ. Compare a run only with one of
  // its own split. The split is drawn over every loaded Session, so
  // --keyed-only leaves each Session in the split it would have had without
  // the flag.
  const scored = new Set(selectSplit("replay", loaded.sessions, opts.split, (s) => s.id, (s) => s.project).map((s) => s.id));
  const sessions = opts.keyedOnly ? keyedSubset(loaded.sessions, scored) : loaded.sessions;
  if (opts.keyedOnly) console.log(`--keyed-only: ${sessions.length} of ${loaded.sessions.length} Sessions carry or answer a key item`);
  console.log(`query arm: ${opts.queryArm.arm} (reply-chars ${opts.queryArm.chars}, reply-scale ${opts.queryArm.scale}${opts.queryArm.terseOnly ? ", terse-only" : ""})`);
  console.log(`replaying ${sessions.length} Sessions from ${Object.keys(perProject).length} projects (${opts.projects.length} directories) into ${opts.backend}`);
  mkdirSync(opts.out, { recursive: true });
  const ndjson = join(opts.out, "scores.ndjson");
  const archive = opts.startupOnly ? readStartupArchive(opts.fromCheckpoints!) : undefined;
  let startup: Parameters<typeof probeCheckpoints>[5];
  if (archive) {
    if (archive.split !== opts.split) throw new Error("startup replay must use the archive's replay split");
    const inputs = join(opts.out, "startup-inputs.json");
    const { resume, out, instance, ...cohortOpts } = opts;
    const keyFiles = opts.decisionKey
      ? [opts.keyPath ?? DECISION_KEY_PATH, opts.keyPath ? `${opts.keyPath}.verdicts.ndjson` : DECISION_VERDICTS_PATH]
      : [];
    const computeFingerprint = () => startupInputFingerprint(archive, loaded.sessions, keyFiles, cohortOpts);
    const digest = await computeFingerprint();
    const fingerprint = JSON.stringify({ digest, out, instance });
    if (resume) {
      if (JSON.parse(readFileSync(inputs, "utf8")) !== fingerprint) throw new Error("startup replay inputs changed since the first probe");
    } else writeJsonAtomic(inputs, fingerprint);
    rmSync(join(opts.out, "summary.json"), { force: true });
    startup = {
      archive,
      digest,
      async certify() {
        if (await computeFingerprint() !== digest) throw new Error("startup replay inputs changed during the probe");
      },
    };
  }
  startNdjson(ndjson, opts.resume && opts.fromCheckpoints !== undefined);
  if (decisions) {
    const warning = unreachableWarning(unreachableOrigins(decisions.key, new Set(sessions.map((x) => x.id))));
    if (warning) console.error(`warning: ${warning}`);
  }
  writeJsonAtomic(join(opts.out, "sessions.json"), sessions.map((x) => x.id));
  if (opts.fromCheckpoints) return probeCheckpoints(opts, loaded, scored, ndjson, decisions, startup);

  const checkpointDir = join(opts.out, "checkpoints");
  const { checkpoints, ingested, resumeAt, seed }: SavePass =
    opts.resume || opts.saveCheckpoints
      ? openSavePass(checkpointDir, opts.resume, sessions, scored)
      : { checkpoints: [], ingested: [], resumeAt: 0 };
  const backend: Backend = opts.backend === "hindsight" ? await startHindsight({ port: opts.hindsightPort }) : await startAgentmemory(opts, seed);
  const scores: SessionScore[] = [];
  const t0 = Date.now();
  try {
    const bytesStart = await backend.storeBytes();
    for (const [i, session] of sessions.entries()) {
      if (i < resumeAt) continue;
      const probeStart = Date.now();
      let score: SessionScore | undefined;
      const checkpointing = scored.has(session.id) && opts.saveCheckpoints;
      // The store a resumed pass starts from is its first Session's checkpoint.
      const alreadySaved = opts.resume && i === resumeAt;
      if (checkpointing && !alreadySaved) {
        checkpoints.push(await backend.checkpoint!(checkpointDir, i, session.id, ingested));
        writeManifest(checkpointDir, checkpoints);
      } else if (scored.has(session.id) && !opts.saveCheckpoints) {
        const probes = await backend.probe(session, opts.maxPrompts);
        score = await withDecisions(scoreSession(session, deriveAnswerKey(session, ingested), probes), session, ingested, probes, decisions);
        scores.push(score);
        appendDurable(ndjson, score);
      }

      const importStart = Date.now();
      let detail = "";
      try {
        detail = await backend.ingest(session);
        ingested.push(session);
      } catch (err) {
        console.warn(`  import failed: ${errorMessage(err)}`);
      }
      const scoredLine = score
        ? `turns=${score.turns} key=${score.outcomes.length} injected=${score.items.length} ` +
          `used=${score.items.filter((x) => x.used).length} hit=${score.outcomes.filter((o) => o.injected).length} `
        : checkpointing
          ? "checkpoint "
          : "unscored ";
      console.log(
        `[${i + 1}/${sessions.length}] ${session.id.slice(0, 8)} ${scoredLine}probe=${Math.round((importStart - probeStart) / 1000)}s ` +
          `import=${Math.round((Date.now() - importStart) / 1000)}s${detail} total=${Math.round((Date.now() - t0) / 1000)}s`,
      );
    }
    const minutes = (Date.now() - t0) / 60_000;
    const metrics = await backend.metrics();
    const llm = metrics && { llm: metrics };
    if (opts.saveCheckpoints) {
      const run = { date: new Date().toISOString(), options: { ...opts, root: undefined, out: undefined }, selection: selectionOf(scored), ...llm, minutes };
      writeJsonAtomic(join(checkpointDir, "run.json"), run);
      console.log(`wrote ${checkpoints.length} checkpoints to ${checkpointDir}`);
      return;
    }
    const meta = { storeBytesStart: bytesStart, storeBytesEnd: await backend.storeBytes() };
    writeRun(opts, scores, meta, backend.providers(), { ...llm, selection: selectionOf(scored), directories: perDirectory, projects: perProject, minutes });
  } finally {
    await backend.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
