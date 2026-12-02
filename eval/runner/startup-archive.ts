import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { MANIFEST, type Checkpoint } from "./replay-checkpoints.js";
import type { ReplaySession } from "./replay-transcript.js";

interface ArchiveRun {
  date?: string;
  options?: { llm?: boolean; split?: string };
  llm?: {
    failedSummarizeCalls?: number;
    summarizedSessions?: number;
    "mem::summarize"?: { totalCalls: number; successCount: number; failureCount: number };
  };
}

export interface StartupArchive {
  directory: string;
  checkpoints: Checkpoint[];
  clockAt: number;
  split: string;
}

export function readStartupArchive(directory: string): StartupArchive {
  const run = JSON.parse(readFileSync(join(directory, "run.json"), "utf8")) as ArchiveRun;
  const clockAt = typeof run?.date === "string" ? Date.parse(run.date) : NaN;
  const split = run?.options?.split;
  if (!Number.isFinite(clockAt) || (split !== "dev" && split !== "holdout" && split !== "all")) {
    throw new Error("startup archive run.json requires a timestamp and a replay split");
  }
  const modern = run.llm?.failedSummarizeCalls;
  const legacy = run.llm?.["mem::summarize"];
  const validLegacy = legacy && [legacy.totalCalls, legacy.successCount, legacy.failureCount]
    .every((count) => Number.isSafeInteger(count) && count >= 0)
    && legacy.totalCalls === legacy.successCount + legacy.failureCount
    && legacy.failureCount === 0;
  if ((modern !== undefined && modern !== 0)
    || (legacy !== undefined && !validLegacy)
    || (modern === undefined && !(validLegacy && legacy.successCount === run.llm?.summarizedSessions)
      && !(run.options?.llm === false && run.llm === undefined))) {
    throw new Error("startup archive needs a valid save pass with zero failed Summary calls");
  }
  const entries: unknown = JSON.parse(readFileSync(join(directory, MANIFEST), "utf8"));
  if (!Array.isArray(entries) || entries.length === 0) throw new Error("startup archive requires a nonempty checkpoint manifest");
  const checkpointFiles = new Set<string>();
  const targetSessions = new Set<string>();
  for (const checkpoint of entries) {
    const valid = checkpoint && typeof checkpoint.sessionId === "string" && checkpoint.sessionId.length > 0
      && typeof checkpoint.file === "string" && checkpoint.file === basename(checkpoint.file) && checkpoint.file.endsWith(".sqlite")
      && Array.isArray(checkpoint.ingested) && checkpoint.ingested.every((id: unknown) => typeof id === "string" && id.length > 0)
      && !checkpoint.ingested.includes(checkpoint.sessionId) && new Set(checkpoint.ingested).size === checkpoint.ingested.length;
    if (!valid || checkpointFiles.has(checkpoint.file) || targetSessions.has(checkpoint.sessionId)) {
      throw new Error("startup archive has an invalid or duplicate checkpoint");
    }
    if (!lstatSync(join(directory, checkpoint.file)).isFile()) throw new Error("startup archive checkpoint is not a regular file");
    checkpointFiles.add(checkpoint.file);
    targetSessions.add(checkpoint.sessionId);
  }
  return { directory, checkpoints: entries, clockAt, split };
}

export async function startupInputFingerprint(
  archive: StartupArchive,
  sessions: readonly ReplaySession[],
  decisionFiles: readonly string[],
  options: unknown,
): Promise<string> {
  const digest = createHash("sha256");
  digest.update(JSON.stringify(options));
  const files = [
    join(archive.directory, "run.json"),
    join(archive.directory, MANIFEST),
    ...archive.checkpoints.map((cp) => join(archive.directory, cp.file)),
    ...sessions.map((session) => {
      if (!session.sourcePath) throw new Error("startup archive replay requires file-backed Sessions");
      return session.sourcePath;
    }),
    ...decisionFiles,
  ];
  for (const path of new Set(files)) {
    const file = createHash("sha256");
    for await (const chunk of createReadStream(path)) file.update(chunk as Buffer);
    digest.update(JSON.stringify([path, file.digest("hex")]));
  }
  return digest.digest("hex");
}
