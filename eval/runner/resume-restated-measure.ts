import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "./durable.js";
import { priorInjections, readEntries, scanCandidates, type Candidate, type Entry } from "./resume-probe.js";
import { skipRestated } from "./resume-restated.js";
import { openSplit, selectSplit } from "./split.js";

// Char side of #610: how much of each resume Injection the skip-restated arm
// removes, and what that costs in compute. No model calls.

interface Tally {
  resumes: number;
  allChars: number;
  nonBoilerplateChars: number;
  removedChars: number;
  emptied: number;
  computeMs: number[];
}

const newTally = (): Tally => ({ resumes: 0, allChars: 0, nonBoilerplateChars: 0, removedChars: 0, emptied: 0, computeMs: [] });

function report(t: Tally) {
  const ms = [...t.computeMs].sort((a, b) => a - b);
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] ?? 0;
  return {
    resumes: t.resumes,
    allChars: t.allChars,
    nonBoilerplateChars: t.nonBoilerplateChars,
    removedChars: t.removedChars,
    removedShareOfNonBoilerplate: t.nonBoilerplateChars ? t.removedChars / t.nonBoilerplateChars : 0,
    removedShareOfAll: t.allChars ? t.removedChars / t.allChars : 0,
    emptiedByTreatment: t.emptied,
    computeMs: { median: at(0.5), p95: at(0.95), max: ms[ms.length - 1] ?? 0 },
  };
}

async function measure(cands: Candidate[]): Promise<Tally> {
  const t = newTally();
  let loaded: { file: string; entries: Entry[] } | undefined;
  for (const c of cands) {
    if (loaded?.file !== c.file) loaded = { file: c.file, entries: await readEntries(c.file) };
    const prior = priorInjections(loaded.entries, c.resume.index);
    const start = process.hrtime.bigint();
    const out = skipRestated(c.resume.injection, prior);
    t.computeMs.push(Number(process.hrtime.bigint() - start) / 1e6);
    t.resumes++;
    t.allChars += c.resume.injection.length;
    t.nonBoilerplateChars += out.nonBoilerplateChars;
    t.removedChars += out.removedChars;
    if (out.text === "") t.emptied++;
  }
  return t;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      mention: { type: "string" },
      newest: { type: "string" },
      root: { type: "string", default: join(homedir(), ".claude/projects") },
      limit: { type: "string", default: "60" },
      label: { type: "string", default: "restated-measure" },
    },
  });
  const { candidates, scanned } = await scanCandidates(values.root as string, [], values.mention, values.newest === undefined ? Infinity : Number(values.newest));
  const split = openSplit(undefined, "resume-probe");
  const dev = selectSplit("resume-probe", candidates, split, (c) => c.resume.id, (c) => c.project);
  const usable = dev.filter((c) => c.usable);
  const cohort = [...usable].sort((a, b) => sha256(a.resume.id).localeCompare(sha256(b.resume.id))).slice(0, Number(values.limit));
  const out = {
    scanned,
    resumesFound: report(await measure(candidates)),
    devUsable: report(await measure(usable)),
    cohort: report(await measure(cohort)),
  };
  mkdirSync(join(REPO_ROOT, "tmp/eval-resume-probe", values.label as string), { recursive: true });
  writeJsonAtomic(join(REPO_ROOT, "tmp/eval-resume-probe", values.label as string, "restated.json"), out);
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
