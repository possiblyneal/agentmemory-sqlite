import { platform } from "node:os";
import * as p from "@clack/prompts";
import { installClaudeCode, type ConnectOptions } from "./claude-code.js";

export const CONNECT_ALIAS = "claude-code";
export const CODEX_HOST = "codex";

export const CONNECT_FLAGS = {
  "--dry-run": { option: "dryRun", help: "show what would change in the selected host's configuration, write nothing" },
  "--force": { option: "force", help: "replace the selected host's agentmemory MCP entry" },
} as const satisfies Record<string, { option: keyof ConnectOptions; help: string }>;

type ConnectFlag = keyof typeof CONNECT_FLAGS;

function isConnectFlag(arg: string): arg is ConnectFlag {
  return Object.hasOwn(CONNECT_FLAGS, arg);
}

export const CONNECT_USAGE = `agentmemory connect [${CONNECT_ALIAS}|${CODEX_HOST}] ${Object.keys(CONNECT_FLAGS)
  .map((f) => `[${f}]`)
  .join(" ")}`;

export function parseConnectArgs(args: string[]): ConnectOptions & { host?: typeof CODEX_HOST } {
  const opts: ConnectOptions = { dryRun: false, force: false };
  let target: typeof CONNECT_ALIAS | typeof CODEX_HOST | undefined;
  for (const a of args) {
    if (isConnectFlag(a)) opts[CONNECT_FLAGS[a].option] = true;
    else if (a.startsWith("-")) {
      throw new Error(
        `Unknown flag: ${a}. \`agentmemory connect\` accepts only ${Object.keys(CONNECT_FLAGS).join(", ")}.`,
      );
    } else {
      const host = a.toLowerCase();
      if (host !== CONNECT_ALIAS && host !== CODEX_HOST) throw new Error(`Unknown agent: ${a}.`);
      if (target && target !== host) throw new Error("Select one host per connect command.");
      target = host;
    }
  }
  return target === CODEX_HOST ? { ...opts, host: target } : opts;
}

export async function runConnect(args: string[]): Promise<void> {
  p.intro("agentmemory connect");

  let opts: ReturnType<typeof parseConnectArgs>;
  try {
    opts = parseConnectArgs(args);
  } catch (err) {
    p.log.error(err instanceof Error ? err.message : String(err));
    p.outro(`Usage: ${CONNECT_USAGE}`);
    process.exit(1);
  }

  if (opts.host === CODEX_HOST) {
    try {
      if (platform() !== "linux") throw new Error("Codex integration requires Linux.");
      const { installCodex } = await import("./codex.js");
      installCodex(opts);
      p.outro(opts.dryRun
        ? "Dry run: nothing was written."
        : "Open a new Codex session and review the agentmemory hooks in /hooks.");
    } catch (err) {
      p.log.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
    return;
  }

  if (platform() === "win32") {
    p.log.warn(
      "Windows: automated `connect` is not supported yet. Install the Claude Code plugin from the possiblyneal/agentmemory-sqlite marketplace instead.",
    );
    p.outro("Windows: manual install required — see docs");
    return;
  }

  const result = await installClaudeCode(opts);
  if (result.kind === "skipped") {
    p.outro(`Claude Code was not wired (${result.reason}).`);
    process.exit(1);
  }
  if (opts.dryRun) {
    p.outro("Dry run: nothing was written.");
    return;
  }
  p.log.info(
    "Next: install agentmemory's 17 skills into Claude Code so it knows when to call the tools:\n  npx skills add possiblyneal/agentmemory-sqlite -y",
  );
  p.outro("Restart Claude Code (or open a new session) to pick up agentmemory.");
}
