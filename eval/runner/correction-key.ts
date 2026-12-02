import { appendDurable, readNdjson } from "./durable.js";
import type { Complete, Decision, DecisionKey, KeyPrompts } from "./decision-key.js";
import { bearsOn, isCorrection } from "./replay-answer-key.js";
import type { ReplaySession } from "./replay-transcript.js";

// A correction key is a decision key whose decisions are the Operator's
// corrections and whose expected items are the prompts that repeat one, so the
// replay's decision scoring measures it unchanged. `superseded` maps a
// correction to a later one that replaced it.
export interface CorrectionKey extends DecisionKey {
  superseded: Record<string, string>;
}

const EXTRACT = `You read what a software Operator typed to their coding Agent. Each prompt may be preceded by what the Agent had just said.
List each CORRECTION: the Operator says the Agent did something wrong or unwanted, or states a standing rule for how the Agent must work (do this, never that), and it should still hold in later work.
Not corrections: new task requests, questions, approvals such as "yes" or "go ahead", status remarks, and fixes only about the one thing just produced (a typo in this line, a wrong value in this file).
Write each correction as one self-contained rule a later reader can apply without the transcript.
Reply with JSON only: {"decisions":[{"input":<number of the input it came from>,"decision":"<rule>"}]}. Reply {"decisions":[]} when there are none.`;

const LABEL = `You match an Operator's new prompts to their earlier corrections.
For each prompt, list the ids of earlier corrections that the Operator is repeating in it: the prompt restates the correction, or complains that the Agent did again what the correction forbade or skipped what it required.
Be strict: shared topic alone is not enough, and a prompt that merely makes a request an earlier correction would also govern is not a repeat. A prompt with no repeated correction gets an empty list.
Reply with JSON only: {"prompts":[{"prompt":<number>,"decisions":["<id>", ...]}]}.`;

export const CORRECTION_PROMPTS: KeyPrompts = { extract: EXTRACT, label: LABEL };

const SUPERSEDE_SYSTEM = `Two corrections an Operator gave their coding Agent, the second given later in the same project.
Decide whether the second replaces, reverses or narrows the first, so that the first should no longer be applied as written.
Reply with JSON only: {"supersedes":true} or {"supersedes":false}.`;

const MAX_PAIRS_PER_CORRECTION = 3;

function parseSupersedes(text: string): boolean {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("reply holds no JSON object");
  return (JSON.parse(text.slice(start, end + 1)) as { supersedes?: unknown }).supersedes === true;
}

// Pairs are chosen by word overlap, the same test the answer key uses, so the
// LLM sees only corrections that could bear on one another.
export async function findSuperseded(
  key: DecisionKey,
  sessions: ReplaySession[],
  complete: Complete,
  cachePath: string,
): Promise<Record<string, string>> {
  const startedAt = new Map(sessions.map((s) => [s.id, s.startedAt]));
  const when = (d: Decision) => `${startedAt.get(d.sessionId) ?? ""}#${String(d.turn ?? 0).padStart(5, "0")}`;
  const cached = new Map<string, boolean>();
  for (const row of readNdjson<{ pair: string; supersedes: boolean }>(cachePath).rows) cached.set(row.pair, row.supersedes);
  const out: Record<string, string> = {};
  for (const older of key.decisions) {
    const later = key.decisions
      .filter((d) => d.project === older.project && d.id !== older.id && when(d) > when(older) && bearsOn(older.text, d.text))
      .slice(0, MAX_PAIRS_PER_CORRECTION);
    for (const newer of later) {
      const pair = `${older.id}>${newer.id}`;
      let verdict = cached.get(pair);
      if (verdict === undefined) {
        verdict = parseSupersedes(await complete(SUPERSEDE_SYSTEM, `First: ${older.text}\nSecond: ${newer.text}`));
        appendDurable(cachePath, { pair, supersedes: verdict });
      }
      if (verdict) {
        out[older.id] = newer.id;
        break;
      }
    }
  }
  return out;
}

// What the treatment arm pins: every typed turn the repo's own correction cue
// (`isCorrection`) matches, worded as the Operator typed it.
export interface DetectedRule {
  sessionId: string;
  project: string;
  turn: number;
  at: string;
  text: string;
}

export function detectRules(session: ReplaySession): DetectedRule[] {
  return session.userTurns
    .filter((t) => isCorrection(t.text))
    .map((t) => ({ sessionId: session.id, project: session.project, turn: t.turn, at: t.timestamp, text: t.text.trim() }));
}

// Rules a Session may be given: those detected in earlier Sessions of its project.
export function rulesBefore(all: DetectedRule[], session: ReplaySession, startedAt: ReadonlyMap<string, string>): DetectedRule[] {
  return all
    .filter((r) => r.project === session.project && (startedAt.get(r.sessionId) ?? "") < session.startedAt)
    .sort((a, b) => a.at.localeCompare(b.at));
}
