import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { failedSessionIndex, parseArmArgs, probeArgs, truncateSavePass } from "./arm-core.js";
import { writeFileAtomic } from "./durable.js";
import { MANIFEST } from "./replay-checkpoints.js";
import { readStartupArchive } from "./startup-archive.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_SAVE_ATTEMPTS = 40;
const MAX_PROBE_ATTEMPTS = 6;
const KEY_FILES = ["decision-key.json", "decision-verdicts.ndjson"];

function killGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
  }
}

function savePassFinishedClean(checkpointDir: string): boolean {
  const runJson = join(checkpointDir, "run.json");
  if (!existsSync(runJson)) return false;
  try {
    const run = JSON.parse(readFileSync(runJson, "utf8")) as { llm?: { failedSummarizeCalls?: number } };
    return (run.llm?.failedSummarizeCalls ?? 0) === 0;
  } catch {
    return false;
  }
}

function run(cwd: string, cmd: string, args: string[]) {
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

// With `watch`, the pass is killed at the first Session whose summarize failed.
function replayPass(tree: string, args: string[], log: string, watch: boolean): Promise<{ code: number | null; failedIndex?: number }> {
  return new Promise((done) => {
    const child = spawn("npm", ["run", "eval:replay", "--", ...args], { cwd: tree, detached: true });
    const stop = () => {
      killGroup(child.pid!, "SIGTERM");
      process.exit(130);
    };
    process.once("SIGINT", stop).once("SIGTERM", stop);
    const out = createWriteStream(log, { flags: "a" });
    let failedIndex: number | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    child.stderr.pipe(out, { end: false });
    createInterface({ input: child.stdout }).on("line", (line) => {
      console.log(line);
      out.write(`${line}\n`);
      const idx = watch && failedIndex === undefined ? failedSessionIndex(line) : undefined;
      if (idx !== undefined) {
        failedIndex = idx;
        killGroup(child.pid!, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child.pid!, "SIGKILL"), 10_000).unref();
      }
    });
    child.on("close", (code) => {
      clearTimeout(killTimer);
      process.off("SIGINT", stop).off("SIGTERM", stop);
      out.end();
      done({ code, failedIndex });
    });
  });
}

function dropFailedCheckpoints(checkpointDir: string, failedIndex: number) {
  const { keep } = truncateSavePass(checkpointDir, failedIndex);
  console.log(`failed summarize in Session ${failedIndex + 1}: ${keep.length > 0 ? `resuming from ${keep.at(-1)!.file}` : "no clean checkpoint left, restarting"}`);
}

async function main() {
  const { ref, label, replayArgs, archive, captureStartup } = parseArmArgs(process.argv.slice(2));
  const archived = archive ? resolve(archive) : undefined;
  if (archived) readStartupArchive(archived);
  const armDir = join(REPO_ROOT, "tmp", "eval-arms", label);
  const tree = join(armDir, "tree");
  const save = join(armDir, "out", "save");
  const probePhase = captureStartup ? "startup-capture" : "probe";
  const probe = join(armDir, "out", probePhase);
  const ready = join(armDir, "ready");
  if (existsSync(armDir) && !existsSync(ready)) throw new Error(`${armDir} exists but its setup never finished; remove the arm or pick a fresh --label`);
  if (existsSync(ready)) {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: tree, encoding: "utf8" }).trim();
    const wanted = execFileSync("git", ["rev-parse", `${ref}^{commit}`], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    if (head !== wanted) throw new Error(`${tree} is at ${head}, not ${ref}; pick a fresh --label or remove the arm`);
    console.log(`continuing arm ${label} in ${tree}`);
  } else {
    mkdirSync(join(armDir, "out"), { recursive: true });
    run(REPO_ROOT, "git", ["worktree", "add", "-b", `eval-arm/${label}`, tree, ref]);
    run(REPO_ROOT, "git", ["worktree", "lock", "--reason", `eval:arm ${label}`, tree]);
    run(tree, "npm", ["ci"]);
    run(tree, "npm", ["run", "build"]);
    // The runner only accepts --out under its own tmp/; link that to the arm's out/.
    mkdirSync(join(tree, "tmp", "eval-replay"), { recursive: true });
    symlinkSync(join(armDir, "out"), join(tree, "tmp", "arm-out"));
    for (const file of KEY_FILES) {
      const from = join(REPO_ROOT, "tmp", "eval-replay", file);
      if (existsSync(from)) copyFileSync(from, join(tree, "tmp", "eval-replay", file));
    }
    writeFileAtomic(ready, `${ref}\n`);
  }
  const treeOut = (name: string) => join(tree, "tmp", "arm-out", name);

  const checkpointDir = archived ?? join(save, "checkpoints");
  let saved = archived !== undefined || savePassFinishedClean(checkpointDir);
  if (!saved) rmSync(join(checkpointDir, "run.json"), { force: true });
  for (let attempt = 1; attempt <= MAX_SAVE_ATTEMPTS && !saved; attempt++) {
    const resume = existsSync(join(checkpointDir, MANIFEST)) ? ["--resume"] : [];
    console.log(`save pass attempt ${attempt} ${resume.join(" ")}`);
    const { code, failedIndex } = await replayPass(tree, [...replayArgs, "--decision-key", "--save-checkpoints", ...resume, "--out", treeOut("save")], join(armDir, "save.log"), true);
    if (failedIndex !== undefined) dropFailedCheckpoints(checkpointDir, failedIndex);
    saved = code === 0 && savePassFinishedClean(checkpointDir);
  }
  if (!saved) throw new Error(`save pass did not finish in ${MAX_SAVE_ATTEMPTS} attempts; see ${join(armDir, "save.log")}`);

  for (let attempt = 1; attempt <= MAX_PROBE_ATTEMPTS; attempt++) {
    console.log(`probe pass attempt ${attempt}`);
    const scoreArgs = captureStartup ? [] : ["--decision-key"];
    const resume = archived && existsSync(join(probe, "scores.ndjson")) ? ["--resume"] : [];
    const { code } = await replayPass(tree, [
      ...probeArgs(replayArgs), "--from-checkpoints", checkpointDir, ...scoreArgs, ...resume, "--out", treeOut(probePhase),
    ], join(armDir, "probe.log"), false);
    if (code === 0) {
      console.log(`arm ${label} done: ${probe}`);
      return;
    }
  }
  throw new Error(`probe pass failed ${MAX_PROBE_ATTEMPTS} times; see ${join(armDir, "probe.log")}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
