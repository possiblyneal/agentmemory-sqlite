import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { prng } from "./burst-core.js";

// The synthetic Session workload shared by eval:burst and eval:late-completions.
export const PROJECT = "burst-bench";
export const CWD = "/work/burst-bench";

// Chunks of this repository's own text, 1.5 to 6.5 KB, the size of a Read result.
export function corpus(): string[] {
  const chunks: string[] = [];
  const rand = prng(7);
  for (const dir of ["src/functions", "src/state", "docs", "eval/runner"]) {
    for (const f of readdirSync(dir, { recursive: true }) as string[]) {
      if (!/\.(ts|md)$/.test(f)) continue;
      const text = readFileSync(join(dir, f), "utf8");
      for (let at = 0; at < text.length; at += 2000 + Math.floor(rand() * 4000)) {
        chunks.push(text.slice(at, at + 1500 + Math.floor(rand() * 5000)));
      }
    }
  }
  return chunks;
}

export function observeBody(sessionId: string, chunk: string, n: number) {
  return {
    hookType: "post_tool_use",
    sessionId,
    project: PROJECT,
    cwd: CWD,
    timestamp: new Date().toISOString(),
    data: { tool_name: "Read", tool_input: { file_path: `/work/burst-bench/f${n}.ts` }, tool_output: chunk },
  };
}

export function promptFrom(chunk: string, rand: () => number): string {
  const words = chunk.match(/[A-Za-z]{5,}/g) ?? ["context"];
  return Array.from({ length: 7 }, () => words[Math.floor(rand() * words.length)]).join(" ");
}
