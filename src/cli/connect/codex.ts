import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as p from "@clack/prompts";
import type { ConnectOptions } from "./claude-code.js";
import { backupFile, logBackup, writeJsonAtomic } from "./util.js";

const hookScripts = {
  SessionStart: "session-start",
  UserPromptSubmit: "prompt-submit",
  PostToolUse: "post-tool-use",
  Stop: "stop",
} as const;

const hookSuffix = " --agentmemory-codex";

type HookGroup = { hooks: Record<string, unknown>[]; [key: string]: unknown };
type HooksConfig = { hooks?: Record<string, HookGroup[]>; [key: string]: unknown };
type McpServer = {
  name: string;
  enabled: boolean;
  transport: { type: string; command?: string; args?: string[] };
};

function codex(args: string[], home: string): string {
  try {
    return execFileSync("codex", args, {
      cwd: existsSync(home) ? home : homedir(),
      env: { ...process.env, CODEX_HOME: home },
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new Error("Codex CLI was not found on PATH.");
    throw new Error(`Codex CLI could not run ${args.join(" ")}. Check the Codex configuration and try again.`);
  }
}

function quoteShell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeCodexHooks(config: unknown, scriptsDir: string): HooksConfig {
  if (!isObject(config) || (config.hooks !== undefined && !isObject(config.hooks))) {
    throw new Error("Codex hooks.json must contain an object with an optional hooks object.");
  }
  const hooks = { ...config.hooks };
  for (const [event, script] of Object.entries(hookScripts)) {
    const groups = hooks[event] ?? [];
    if (!Array.isArray(groups) || groups.some(
      (group) => !isObject(group) || !Array.isArray(group.hooks) || !group.hooks.every(isObject),
    )) {
      throw new Error(`Codex hooks.json has invalid ${event} hook groups.`);
    }
    const scriptPath = join(scriptsDir, `${script}.mjs`);
    if (!existsSync(scriptPath)) throw new Error(`Missing built hook: ${scriptPath}. Rebuild agentmemory first.`);
    const command = `${quoteShell(process.execPath)} ${quoteShell(scriptPath)}${hookSuffix}`;
    const retained: HookGroup[] = [];
    for (const group of groups as HookGroup[]) {
      const handlers = group.hooks.filter(
        (hook) => typeof hook.command !== "string" || !hook.command.endsWith(hookSuffix),
      );
      if (handlers.length || group.hooks.length === 0) retained.push({ ...group, hooks: handlers });
    }
    hooks[event] = [...retained, { hooks: [{ type: "command", command, timeout: 5 }] }];
  }
  return { ...config, hooks } as HooksConfig;
}

function readHooks(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export function installCodex(opts: ConnectOptions): void {
  const home = resolve(process.env["CODEX_HOME"] || join(homedir(), ".codex"));
  const hooksPath = join(home, "hooks.json");
  const scriptsDir = new URL("./hooks/", import.meta.url);
  const rawHooks = readHooks(hooksPath);
  const before: unknown = rawHooks === undefined ? {} : JSON.parse(rawHooks);
  const next = mergeCodexHooks(before, fileURLToPath(scriptsDir));

  // Read the user layer without letting the invoking project's MCP config mask it.
  const homeExists = existsSync(home);
  if (!homeExists) codex(["--version"], home);
  const current = homeExists
    ? (JSON.parse(codex(["mcp", "list", "--json"], home)) as McpServer[]).find((server) => server.name === "agentmemory")
    : undefined;
  const matches = current?.enabled && current.transport.type === "stdio"
    && current.transport.command === "agentmemory"
    && current.transport.args?.length === 1 && current.transport.args[0] === "mcp";
  if (current && !matches && !opts.force) {
    throw new Error("Codex already has a different or disabled agentmemory MCP entry. Use --force to replace it.");
  }
  if (opts.dryRun) {
    p.log.info(`[dry-run] Would register agentmemory MCP and four lifecycle hooks in ${home}.`);
    return;
  }
  if (!matches || opts.force) {
    mkdirSync(home, { recursive: true });
    codex(["mcp", "add", "agentmemory", "--", "agentmemory", "mcp"], home);
  }
  if (JSON.stringify(before) !== JSON.stringify(next)) {
    if (readHooks(hooksPath) !== rawHooks) throw new Error("Codex hooks.json changed during setup. Run connect again to merge it.");
    if (rawHooks !== undefined) logBackup(backupFile(hooksPath, "codex-hooks"));
    writeJsonAtomic(hooksPath, next);
  }
  p.log.info("Set AGENTMEMORY_INJECT_CONTEXT=true in agentmemory configuration to enable recall injection.");
}
