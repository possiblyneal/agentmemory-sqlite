import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { writeJsonAtomic } from "./durable.js";
import { daemonCall } from "./daemon-http.js";
import { prng } from "./burst-core.js";
import { CWD, PROJECT, corpus, observeBody, promptFrom } from "./burst-workload.js";
import { pairCalls, tally, type DaemonRecord, type HookCall, type Tally } from "./late-completions-core.js";
import { startSandbox } from "./sandbox.js";
import { INJECT_TIMEOUT_MS } from "../../src/hooks/_missed-injection.js";

// Hook outcome against daemon outcome (#595). Sessions run the eval:burst
// workload over its seeded store. Each hook call carries an opaque request id
// kept client side; after the run the daemon's Injection Records are read back
// per Session and paired to the calls. A call the hook abandoned at
// INJECT_TIMEOUT_MS whose record is non-empty is a late useful completion: the
// daemon counted an Injection the Agent never saw.
const { values } = parseArgs({
  options: {
    label: { type: "string", default: "burst" },
    seed: { type: "string", default: "tmp/eval-burst/seed-20000.sqlite" },
    sessions: { type: "string", default: "32" },
    runs: { type: "string", default: "3" },
    think: { type: "string", default: "3000" },
    "prompt-every": { type: "string", default: "8" },
    spread: { type: "string", default: "2000" },
    duration: { type: "string", default: "30000" },
    instance: { type: "string", default: "595" },
    out: { type: "string", default: "tmp/eval-late-completions" },
  },
});
const N = Number(values.sessions);
const RUNS = Number(values.runs);
const THINK_MS = Number(values.think);
const PROMPT_EVERY = Number(values["prompt-every"]);
const SPREAD_MS = Number(values.spread);
const DURATION_MS = Number(values.duration);
const OUT = resolve(values.out!);
const SEED_FILE = resolve(values.seed!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const load1 = () => Number(readFileSync("/proc/loadavg", "utf8").split(" ")[0]);

interface RunFile {
  label: string;
  run: number;
  sessions: number;
  loadBefore: number;
  promptEvery: number;
  tally: Tally;
  bySource: Record<string, Tally>;
}

async function hookCall(
  base: string,
  path: "prompt-context" | "session/start",
  requestId: string,
  sessionId: string,
  body: unknown,
  calls: HookCall[],
): Promise<void> {
  const sentAt = Date.now();
  const t0 = performance.now();
  let timedOut = false;
  try {
    await daemonCall(base, path, { body, timeoutMs: INJECT_TIMEOUT_MS });
  } catch {
    timedOut = true;
  }
  calls.push({
    requestId,
    sessionId,
    source: path === "session/start" ? "session-start" : "prompt-submit",
    sentAt,
    ms: performance.now() - t0,
    timedOut,
  });
}

async function oneRun(chunks: string[], run: number): Promise<RunFile> {
  const loadBefore = load1();
  const sandbox = await startSandbox({ instance: Number(values.instance), embeddings: "none", seed: SEED_FILE });
  try {
    const base = sandbox.baseUrl;
    const calls: HookCall[] = [];
    const rand = prng(1000 + run);
    const t0 = Date.now();
    const sessionIds: string[] = [];
    await Promise.all(
      Array.from({ length: N }, async (_, i) => {
        const sessionId = `late-${run}-${i}`;
        sessionIds.push(sessionId);
        await sleep(rand() * SPREAD_MS);
        await hookCall(base, "session/start", `${sessionId}#start`, sessionId, { sessionId, project: PROJECT, cwd: CWD }, calls);
        await sleep(1000 + rand() * 2000);
        let step = 0;
        while (Date.now() - t0 < SPREAD_MS + DURATION_MS) {
          const chunk = chunks[Math.floor(rand() * chunks.length)];
          if (step % PROMPT_EVERY === 0) {
            const prompt = promptFrom(chunk, rand);
            await hookCall(base, "prompt-context", `${sessionId}#${step}`, sessionId, { sessionId, project: PROJECT, prompt }, calls);
            void daemonCall(base, "observe", {
              body: { ...observeBody(sessionId, "", step), hookType: "prompt_submit", data: { prompt } },
            }).catch(() => {});
          }
          void daemonCall(base, "observe", { body: observeBody(sessionId, chunk, step) }).catch(() => {});
          step++;
          await sleep(THINK_MS * (0.5 + rand()));
        }
      }),
    );
    // The daemon finishes what the hooks abandoned; wait for the last of it.
    await sleep(15_000);
    const records: DaemonRecord[] = [];
    for (const sessionId of sessionIds) {
      const { body } = await daemonCall<{ injections: DaemonRecord[] }>(
        base,
        `injections?sessionId=${encodeURIComponent(sessionId)}`,
      );
      records.push(...body.injections);
    }
    const paired = pairCalls(calls, records);
    return {
      label: values.label!,
      run,
      sessions: N,
      loadBefore,
      promptEvery: PROMPT_EVERY,
      tally: tally(paired),
      bySource: {
        "prompt-submit": tally(paired.filter((p) => p.call.source === "prompt-submit")),
        "session-start": tally(paired.filter((p) => p.call.source === "session-start")),
      },
    };
  } finally {
    await sandbox.stop();
  }
}

async function main() {
  const dir = join(OUT, values.label!);
  mkdirSync(dir, { recursive: true });
  const chunks = corpus();
  if (!existsSync(SEED_FILE)) throw new Error(`${SEED_FILE} missing; build it with npm run eval:burst -- --runs 0`);
  for (let run = 1; run <= RUNS; run++) {
    const file = join(dir, `run-${run}.json`);
    if (existsSync(file)) continue;
    const result = await oneRun(chunks, run);
    writeJsonAtomic(file, result);
    const t = result.tally;
    console.log(
      `${values.label} run ${run}: load ${result.loadBefore.toFixed(1)}, calls ${t.calls}, ${JSON.stringify(t.counts)}, late lag p50/p95/max ${t.lateLagMs.p50}/${t.lateLagMs.p95}/${t.lateLagMs.max} ms`,
    );
  }
}

await main();
