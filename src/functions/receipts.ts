import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ISdk } from "../engine/types.js";
import type { StateKV } from "../state/kv.js";
import { KV } from "../state/schema.js";
import { logger } from "../logger.js";

export const RECEIPT_EVENTS = ["session-start", "prompt-submit", "pre-compact"] as const;
export type ReceiptEvent = (typeof RECEIPT_EVENTS)[number];

export const RECEIPT_BYTE_CAP = 256 * 1024 * 1024;
const TRACE_SESSIONS = 64;
const SNAPSHOT_SCOPES = [
  ["memories", KV.memories],
  ["lessons", KV.lessons],
] as const;
const COUNTED_SCOPES = [
  ["sessions", KV.sessions],
  ["summaries", KV.summaries],
  ["semantic", KV.semantic],
  ["insights", KV.insights],
  ...SNAPSHOT_SCOPES,
] as const;
const BOOT_ID = randomUUID();

export interface PromptTrace {
  promptSha: string;
  query: string;
  candidates: string[];
  pool: string[];
  passed: string[];
  injected: string[];
}

const traces = new Map<string, PromptTrace>();

export function receiptsEnabled(): boolean {
  return process.env["AGENTMEMORY_RECEIPTS"] === "true";
}

export function noteTrace(sessionId: string, trace: PromptTrace): void {
  if (!receiptsEnabled()) return;
  traces.delete(sessionId);
  traces.set(sessionId, trace);
  while (traces.size > TRACE_SESSIONS) traces.delete(traces.keys().next().value as string);
}

function takeTrace(sessionId: string, promptSha: string | undefined): PromptTrace | undefined {
  const trace = traces.get(sessionId);
  if (!trace || trace.promptSha !== promptSha) return undefined;
  traces.delete(sessionId);
  return trace;
}

export function promptSha(prompt: string): string {
  return createHash("sha256").update(prompt).digest("hex");
}

export function receiptsDir(): string {
  return join(process.env["AGENTMEMORY_DATA_DIR"] || join(homedir(), ".agentmemory"), "receipts");
}

export interface ReceiptInput {
  sessionId: string;
  project?: string;
  event: ReceiptEvent;
  checkout: unknown;
  transcript?: { path: string; bytes: number };
  promptSha?: string;
}

interface ScopedRow {
  project?: string;
  global?: boolean;
}

let usedBytes: number | undefined;

async function directoryBytes(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? await directoryBytes(path) : (await stat(path)).size;
  }
  return total;
}

async function writeBlob(dir: string, value: unknown[]): Promise<string> {
  const text = JSON.stringify(value);
  const digest = createHash("sha256").update(text).digest("hex");
  const path = join(dir, "blobs", `${digest}.json`);
  const exists = await stat(path).then(() => true, () => false);
  if (!exists) {
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(temp, text);
    await rename(temp, path);
    usedBytes = (usedBytes ?? 0) + text.length;
  }
  return digest;
}

async function storeState(kv: StateKV, dir: string, project: string | undefined) {
  const scopes: Record<string, { count: number; writeGeneration: number }> = {};
  for (const [name, scope] of COUNTED_SCOPES) {
    scopes[name] = { count: await kv.count(scope), writeGeneration: await kv.writeGeneration(scope) };
  }
  const snapshots: Record<string, string> = {};
  for (const [name, scope] of SNAPSHOT_SCOPES) {
    const rows = (await kv.list<ScopedRow>(scope)).filter(
      (row) => row.global === true || !row.project || row.project === project,
    );
    snapshots[name] = await writeBlob(dir, rows);
  }
  return { bootId: BOOT_ID, scopes, snapshots };
}

export function registerReceiptFunction(sdk: ISdk, kv: StateKV): void {
  sdk.registerFunction("mem::receipt", async (data: ReceiptInput) => {
    if (!receiptsEnabled()) return { success: true, skipped: "disabled" };
    const dir = receiptsDir();
    await mkdir(join(dir, "blobs"), { recursive: true });
    usedBytes ??= await directoryBytes(dir);
    if (usedBytes >= RECEIPT_BYTE_CAP) return { success: true, skipped: "byte-cap" };

    const at = new Date().toISOString();
    const receipt = {
      schema: 1,
      at,
      sessionId: data.sessionId,
      project: data.project,
      event: data.event,
      checkout: data.checkout,
      transcript: data.transcript,
      store: await storeState(kv, dir, data.project),
      ...(data.event === "prompt-submit" && { trace: takeTrace(data.sessionId, data.promptSha) ?? null }),
    };
    const line = `${JSON.stringify(receipt)}\n`;
    await appendFile(join(dir, `${data.sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}.ndjson`), line);
    usedBytes += line.length;
    logger.info("Receipt written", { sessionId: data.sessionId, event: data.event });
    return { success: true, at };
  });
}
