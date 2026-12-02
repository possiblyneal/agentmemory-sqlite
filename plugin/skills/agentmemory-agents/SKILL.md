---
name: agentmemory-agents
description: Set up agentmemory for Claude Code or Codex CLI on Linux. Use when connecting either host, checking supported agents, or troubleshooting missing MCP tools or hooks.
user-invocable: false
---

The Claude Code marketplace plugin registers the MCP server, lifecycle hooks, and skills.

## Quick start

```bash
/plugin marketplace add possiblyneal/agentmemory-sqlite
/plugin install agentmemory
```

Restart the session, then confirm Claude Code lists agentmemory's tools under `/mcp`.

## Workflow

1. Use the plugin for automatic capture in Claude Code.
2. Without the plugin, `agentmemory connect` merges the MCP server into `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` when that is set), backs the file up first and preserves any existing servers. It wires tools only: no hooks, no skills. `--dry-run` previews the change and `--force` rewrites an existing entry.
3. Verify: with a server running, Claude Code shows the full tool set. Only 7 tools means `agentmemory mcp` could not reach a server (see ../_shared/TROUBLESHOOTING.md).

## Codex CLI on Linux

1. Install agentmemory by cloning `possiblyneal/agentmemory-sqlite` and running
   `npm ci`, `npm run build`, and `npm link` in the checkout.
2. Run `agentmemory connect codex` to register MCP and the lifecycle hooks.
   The hooks use the built scripts in that checkout. Re-run connect if the checkout moves.
3. Run `agentmemory` if the daemon is down. For a custom daemon or tool set,
   put `AGENTMEMORY_URL`, `AGENTMEMORY_SECRET`, and `AGENTMEMORY_TOOLS` as
   needed in `~/.agentmemory/.env` so both the hooks and MCP shim can read them.
   Codex filters the environment it passes to MCP servers.
4. Open a new Codex session and review the agentmemory hooks in `/hooks`.
   Capture runs after you trust the hooks. Set `AGENTMEMORY_INJECT_CONTEXT=true`
   in `~/.agentmemory/.env` for recall at session start, after compaction, and
   on prompt submit. Confirm the MCP tools in `/mcp`.

## See also

- agentmemory-hooks, agentmemory-mcp-tools, agentmemory-rest-api.

## Reference

The `connect` flags live in REFERENCE.md, generated from `src/cli/connect/index.ts`.
