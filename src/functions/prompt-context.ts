import type { ISdk } from "../engine/types.js";
import type { InjectedRef, Lesson, Memory, SessionSummary } from "../types.js";
import { KV } from "../state/schema.js";
import type { StateKV } from "../state/kv.js";
import { logger } from "../logger.js";
import { estimateTokens } from "../utils/tokens.js";
import { escapeXml } from "../utils/xml.js";
import { isTersePrompt, MAX_REPLY_QUERY_CHARS } from "../utils/terse-prompt.js";
import { getPromptRerankConfig } from "../config.js";
import { lessonToObservation } from "../state/memory-utils.js";
import { gateByRelevance } from "./prompt-rerank.js";
import { noteTrace, promptSha } from "./receipts.js";
import { searchLessons } from "./lessons.js";
import { injectedInSession, refKey, withFiles } from "./injections.js";
import { newerAboveShadowed, shadowedMemoryIds } from "./memory-shadow.js";
import { cutDecision, decidedAt, summaryCovers } from "./summarize.js";

// Chosen against the prompt-submit path of eval/data/coding-agent-life-v2
// (BM25-only): gold matches score 6.7–25, bare acknowledgements and
// unrelated prompts top out near 4.5. BM25 scores grow with corpus size, so
// the relative cutoff does most of the work on a large store.
// MIN_PROMPT_WORDS floors the final query; isTersePrompt only decides whether
// the Agent's reply is appended to it.
const MIN_PROMPT_WORDS = 3;
const MIN_SCORE = 5;
const MIN_SCORE_RATIO_TO_BEST = 0.5;
const MAX_RESULTS = 3;
const MAX_NARRATIVE_CHARS = 400;
export const MAX_DECISIONS = 10;
const SEARCH_LIMIT = 30;
// The reranker's latency grows past 10 documents, so a Lesson takes the last
// place in the pool rather than adding one (docs/benchmarks/2026-10-20-gate-pool.md).
const GATE_POOL = 10;
// Enough to find one Lesson not already pinned at session start.
const LESSON_LOOKAHEAD = 20;
const MAX_LESSON_CHARS = 1200;
const AMENDMENT_MIN_RATIO = 0.35;
const AMENDMENT_MIN_LEAD = 1.25;

interface SearchHit {
  score: number;
  sessionId: string;
  observation: { id: string; timestamp?: string; title?: string; narrative?: string; files?: string[] };
}

type NarratedHit = SearchHit & { observation: { narrative: string } };

export interface PromptContextResult {
  context: string;
  tokens: number;
  injected: InjectedRef[];
  gateRejected?: boolean;
}

const EMPTY: PromptContextResult = { context: "", tokens: 0, injected: [] };

function lessonCandidate(lesson: Lesson): Candidate {
  return {
    hit: { score: 0, sessionId: "lesson", observation: lessonToObservation(lesson) },
    ref: { kind: "lesson", id: lesson.id },
    lesson,
  };
}

function lessonText({ content, context }: Lesson): string {
  const text = `Lesson from past work: ${content.slice(0, MAX_LESSON_CHARS)}${context ? ` (shows up as: ${context})` : ""}`;
  return escapeXml(text);
}

function wordCount(prompt: string): number {
  return prompt.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

export function isBelowWordFloor(prompt: string, reply: string | undefined): boolean {
  return wordCount(queryFor(prompt, reply)) < MIN_PROMPT_WORDS;
}

// A terse prompt ("go ahead", "2") answers the Agent's last reply, so the
// reply's end is what it is about (#310, docs/benchmarks/2026-11-08-terse-prompt-query.md).
export function queryFor(prompt: string, reply: string | undefined): string {
  const trimmed = prompt.trim();
  const tail = reply?.trim().slice(-MAX_REPLY_QUERY_CHARS).trim();
  return tail && isTersePrompt(trimmed) ? `${trimmed}\n${tail}` : trimmed;
}

// mem::search returns Memories in the Observation shape, under the
// Memory's own id, so only the Memory store can tell the two apart.
async function candidateFor(kv: StateKV, hit: NarratedHit): Promise<Candidate> {
  const memory = await kv.get<Memory>(KV.memories, hit.observation.id).catch(() => null);
  const ref = withFiles({ kind: memory ? "memory" : "observation", id: hit.observation.id }, hit.observation.files);
  return { hit, ref, ...(memory && { memoryAt: memory.updatedAt ?? memory.createdAt }) };
}

type Candidate = { hit: NarratedHit; ref: InjectedRef; memoryAt?: string; lesson?: Lesson };
type Resolved = Candidate & { summary: SessionSummary | null };

// An Observation a Session Summary covers is a fragment of a conversation
// whose conclusions the Summary already holds, so the Session's decisions
// stand in for it.
async function withCoveringSummaries(kv: StateKV, ranked: Candidate[]): Promise<Resolved[]> {
  const summaries = await Promise.all(
    ranked.map(({ hit, ref }) =>
      ref.kind === "observation" ? kv.get<SessionSummary>(KV.summaries, hit.sessionId).catch(() => null) : null,
    ),
  );
  return ranked.map((c, i) => {
    const summary = summaries[i];
    const { timestamp } = c.hit.observation;
    const covers = !!summary?.keyDecisions?.length && !!timestamp && summaryCovers(summary, timestamp);
    return { ...c, summary: covers ? summary : null };
  });
}

// A newer Memory that contradicts a passed one in different words can score
// below the floor or fail the gate, which would leave the stale claim given
// alone. Such a Memory is admitted directly above the first passed Memory it
// shadows. The newest claim is judged over every Memory hit, those already
// injected this Session included, so an intermediate claim is never given as
// the current one.
async function withShadowingMemories(
  kv: StateKV,
  passed: Candidate[],
  leftOut: NarratedHit[],
  seen: Set<string>,
): Promise<Candidate[]> {
  const passedMemoryIds = passed.filter(({ ref }) => ref.kind === "memory").map(({ ref }) => ref.id);
  if (passedMemoryIds.length === 0) return passed;
  const extra = (await Promise.all(leftOut.map((r) => candidateFor(kv, r)))).filter(({ ref }) => ref.kind === "memory");
  const [amongPassed, amongAll] = await Promise.all([
    shadowedMemoryIds(kv, passedMemoryIds),
    shadowedMemoryIds(kv, [...passedMemoryIds, ...extra.map(({ ref }) => ref.id)]),
  ]);
  const shadowers = new Set(passedMemoryIds.map((id) => amongAll.get(id)));
  const admitted = extra.filter(({ ref }) => shadowers.has(ref.id) && !amongAll.has(ref.id) && !seen.has(refKey(ref)));
  const ordered = newerAboveShadowed(passed, ({ ref }) => ref.id, amongPassed);
  for (const memory of admitted) {
    ordered.splice(
      ordered.findIndex(({ ref }) => amongAll.get(ref.id) === memory.ref.id),
      0,
      memory,
    );
  }
  return ordered;
}

// A covered Session renders once however many of its Observations hit, so
// the result budget counts Sessions, not hits: a second hit from the same
// Session would spend a slot another Session could use.
function distinctUnits(ranked: Resolved[]): Resolved[] {
  const sessions = new Set<string>();
  const units: Resolved[] = [];
  for (const r of ranked) {
    if (r.summary && sessions.has(r.hit.sessionId)) continue;
    if (r.summary) sessions.add(r.hit.sessionId);
    units.push(r);
  }
  return units;
}

// A Session that amends another's rules restates them, so a search on those
// rules finds it. Measured on sdebench's amended tasks against 140 decoys: the
// amendment is the closest other Session, scores at least 0.35 of the
// Session's own best hit and leads the runner-up by 1.25x; a decoy rarely
// does all three while also being the later Session. Memory hits carry no
// Session's decisions, and skipped Sessions cannot be given, so neither
// competes for the lead.
async function laterAmendment(
  sdk: ISdk,
  kv: StateKV,
  given: Resolved & { summary: SessionSummary },
  skip: (sessionId: string) => boolean,
  project?: string,
): Promise<Resolved | null> {
  const ownId = given.hit.sessionId;
  const { results } = await sdk.trigger<{ query: string; limit: number; project?: string }, { results: SearchHit[] }>({
    function_id: "mem::search",
    payload: {
      query: [given.summary.title, ...given.summary.keyDecisions.slice(0, MAX_DECISIONS)].join(" "),
      limit: SEARCH_LIMIT,
      ...(project && { project }),
    },
  });
  const memories = await Promise.all(results.map((r) => kv.get<Memory>(KV.memories, r.observation.id).catch(() => null)));
  const bestPerSession = new Map<string, SearchHit>();
  results.forEach((r, i) => {
    if (memories[i] || (r.sessionId !== ownId && skip(r.sessionId))) return;
    if ((bestPerSession.get(r.sessionId)?.score ?? -Infinity) < r.score) bestPerSession.set(r.sessionId, r);
  });
  const own = bestPerSession.get(ownId)?.score ?? 0;
  bestPerSession.delete(ownId);
  const [top, runnerUp] = [...bestPerSession.values()].sort((a, b) => b.score - a.score);
  if (!top?.observation.narrative) return null;
  if (top.score < own * AMENDMENT_MIN_RATIO || (runnerUp && top.score < runnerUp.score * AMENDMENT_MIN_LEAD)) return null;
  const hit = top as NarratedHit;
  const ref = withFiles({ kind: "observation", id: hit.observation.id }, hit.observation.files);
  const [amendment] = await withCoveringSummaries(kv, [{ hit, ref }]);
  return amendment.summary && decidedAt(amendment.summary) > decidedAt(given.summary) ? amendment : null;
}

// Only the best-ranked Session is checked for an amendment: each check is a
// full BM25 search, and the checks run one after another on the search
// lane, so three of them took most of a prompt's time. An amendment that
// cannot be looked up is left out; the Sessions already chosen are still given.
async function withLaterAmendments(
  sdk: ISdk,
  kv: StateKV,
  chosen: Resolved[],
  skip: (sessionId: string) => boolean,
  project?: string,
): Promise<Resolved[]> {
  const given = new Set(chosen.filter((c) => c.summary).map((c) => c.hit.sessionId));
  const lead = chosen.find((c) => c.summary);
  if (!lead?.summary) return chosen;
  const amendment = await laterAmendment(sdk, kv, { ...lead, summary: lead.summary }, (id) => given.has(id) || skip(id), project).catch(() => null);
  return amendment ? [...chosen, amendment] : chosen;
}

// Decisions lead, newest Session first, so a later Session that amends a
// rule is read before the rule it replaces. A Memory dated after a Session
// is not placed behind it, since it may be the claim that replaced a decision:
// those Memories take their place among the Sessions by date.
function renderWithSessionDecisions(chosen: Resolved[]) {
  type Entry =
    | { at: string; session: { sessionId: string; summary: SessionSummary } }
    | { at: string; memory: { text: string; ref: InjectedRef } };
  const fragments: string[] = [];
  const fragmentRefs: InjectedRef[] = [];
  const sessions: Entry[] = [];
  for (const { hit, summary } of chosen) {
    if (!summary) continue;
    sessions.push({ at: decidedAt(summary), session: { sessionId: hit.sessionId, summary } });
  }
  const oldestAt = sessions.reduce((min, e) => (e.at < min ? e.at : min), "\uffff");
  const timeline: Entry[] = [...sessions];
  for (const { hit, ref, summary, memoryAt, lesson } of chosen) {
    if (summary) continue;
    const text = lesson ? lessonText(lesson) : escapeXml(hit.observation.narrative.slice(0, MAX_NARRATIVE_CHARS));
    if (memoryAt && memoryAt > oldestAt) {
      timeline.push({ at: memoryAt, memory: { text, ref } });
    } else {
      fragments.push(text);
      fragmentRefs.push(ref);
    }
  }
  timeline.sort((a, b) => b.at.localeCompare(a.at));
  const lines: string[] = [];
  const injected: InjectedRef[] = [];
  for (const entry of timeline) {
    if ("memory" in entry) {
      lines.push(entry.memory.text);
      injected.push(entry.memory.ref);
      continue;
    }
    const { sessionId, summary } = entry.session;
    if (!lines.length || !injected.some((r) => r.kind === "summary")) {
      lines.push("Requirements the user settled in past Sessions of this project. They still hold: where the task touches what a rule governs, apply it with its exact values, even where the current code does not follow it yet. Newest Session first; where two of these conflict, the newer one holds.");
    }
    lines.push(
      `Session "${escapeXml(summary.title)}" (${entry.at.slice(0, 10)}):`,
      ...summary.keyDecisions.slice(0, MAX_DECISIONS).map((d) => `- ${escapeXml(cutDecision(d))}`),
    );
    injected.push(withFiles({ kind: "summary", id: sessionId }, summary.filesModified));
  }
  return { lines: [...lines, ...fragments], injected: [...injected, ...fragmentRefs] };
}

export function registerPromptContextFunction(sdk: ISdk, kv: StateKV): void {
  sdk.registerFunction(
    "mem::prompt-context",
    async (data: { sessionId: string; prompt: string; project?: string; reply?: string }): Promise<PromptContextResult> => {
      const prompt = queryFor(data.prompt, data.reply);
      if (wordCount(prompt) < MIN_PROMPT_WORDS) return EMPTY;

      const [search, seen, lessons] = await Promise.all([
        sdk
          .trigger<{ query: string; limit: number; project?: string }, { results: SearchHit[] }>({
            function_id: "mem::search",
            payload: {
              query: prompt,
              limit: SEARCH_LIMIT,
              ...(data.project && { project: data.project }),
            },
          }),
        injectedInSession(kv, data.sessionId),
        searchLessons(kv, prompt, data.project, LESSON_LOOKAHEAD),
      ]);

      // This Session's own Observations are already in the Agent's context.
      const earlier = search.results.filter((r) => r.sessionId !== data.sessionId);
      const best = earlier[0]?.score ?? 0;
      const floor = Math.max(MIN_SCORE, best * MIN_SCORE_RATIO_TO_BEST);
      const strong = earlier.filter(
        (r): r is NarratedHit =>
          r.score >= floor && !!r.observation.narrative && !seen.has(refKey({ kind: "summary", id: r.sessionId })),
      );
      const candidates = (await Promise.all(strong.map((r) => candidateFor(kv, r)))).filter(
        ({ ref }) => !seen.has(refKey(ref)),
      );
      // A Lesson is injected only on the reranker's word, above its own floor,
      // and never in the BM25 fallback.
      const lesson = lessons.find((l) => !seen.has(refKey({ kind: "lesson", id: l.id })));
      const pool = lesson
        ? [...candidates.slice(0, GATE_POOL - 1), lessonCandidate(lesson)]
        : candidates.slice(0, GATE_POOL);
      const gate = await gateByRelevance(prompt, pool, ({ hit }) => hit.observation);
      const { lessonMinScore } = getPromptRerankConfig();
      const passed = gate
        ? gate.filter(({ item, score }) => !item.lesson || score >= lessonMinScore).map(({ item }) => item)
        : candidates;
      const passedIds = new Set(passed.map(({ hit }) => hit.observation.id));
      const leftOut = earlier.filter(
        (r): r is NarratedHit => !!r.observation.narrative && !passedIds.has(r.observation.id),
      );
      const traceFor = (injected: InjectedRef[]) =>
        noteTrace(data.sessionId, {
          promptSha: promptSha(data.prompt),
          query: prompt,
          candidates: earlier.map((r) => r.observation.id),
          pool: pool.map(({ hit }) => hit.observation.id),
          passed: [...passedIds],
          injected: injected.map(refKey),
        });
      const gated = await withShadowingMemories(kv, passed, leftOut, seen);
      const chosen = distinctUnits(await withCoveringSummaries(kv, gated)).slice(0, MAX_RESULTS);
      if (chosen.length === 0) {
        traceFor([]);
        return gate && pool.length > 0 && passed.length === 0 ? { ...EMPTY, gateRejected: true } : EMPTY;
      }

      const withAmendments = await withLaterAmendments(
        sdk,
        kv,
        chosen,
        (id) => id === data.sessionId || seen.has(refKey({ kind: "summary", id })),
        data.project,
      );
      const { lines, injected } = renderWithSessionDecisions(withAmendments);
      traceFor(injected);
      const context = `<agentmemory-relevant-context>\n${lines.join("\n")}\n</agentmemory-relevant-context>`;

      logger.info("Prompt context built", {
        sessionId: data.sessionId,
        project: data.project,
        results: injected.length,
        contextLength: context.length,
      });

      return {
        context,
        tokens: estimateTokens(context),
        injected,
      };
    },
  );
}
