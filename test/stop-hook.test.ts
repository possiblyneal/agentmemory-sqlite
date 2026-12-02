import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";

const HOOK_DIR = join(import.meta.dirname, "..", "plugin", "scripts");

interface Seen {
  url: string;
  body: Record<string, unknown>;
}

describe("stop hook — the turn-ending reply", () => {
  let server: Server;
  let url = "";
  let seen: Seen[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ url: req.url ?? "", body: JSON.parse(raw || "{}") });
        res.setHeader("Content-Type", "application/json");
        res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address();
    url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function runHook(hook: string, stdin: object): Promise<number | null> {
    seen = [];
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(HOOK_DIR, `${hook}.mjs`)], {
        env: { PATH: process.env["PATH"] ?? "", HOME: process.env["HOME"], AGENTMEMORY_URL: url },
        stdio: ["pipe", "ignore", "ignore"],
      });
      child.on("error", reject);
      child.on("close", resolve);
      child.stdin.end(JSON.stringify(stdin));
    });
  }

  it("posts the reply as a stop Observation, its head and tail capped at 4,000 chars, besides ending the turn", async () => {
    const code = await runHook("stop", {
      session_id: "ses_stop",
      cwd: "/tmp/fake-project",
      last_assistant_message: `${"h".repeat(3000)}${"t".repeat(2000)}`,
    });
    expect(code).toBe(0);

    const observe = seen.find((s) => s.url === "/agentmemory/observe");
    expect(observe?.body["hookType"]).toBe("stop");
    expect(observe?.body["sessionId"]).toBe("ses_stop");
    expect(observe?.body["data"]).toEqual({ last_message: `${"h".repeat(2000)}\n…\n${"t".repeat(2000)}` });
    expect(seen.find((s) => s.url === "/agentmemory/session/end")?.body).toEqual({
      sessionId: "ses_stop",
      turnEnd: true,
    });
  });

  it.each(["post-tool-use", "post-tool-failure"])("forwards execution identity from the %s hook", async (hook) => {
    await runHook(hook, {
      session_id: "s1", tool_name: "Read", tool_input: {}, agent_id: "agent-one", agent_type: "Explore",
    });
    expect(seen[0].body.data).toMatchObject({ agent_id: "agent-one", agent_type: "Explore" });
  });

  it.each([
    { hookData: { tool_response: "", tool_output: "legacy" }, expected: { tool_output: "" } },
    { hookData: { tool_output: "legacy" }, expected: { tool_output: "legacy" } },
    {
      hookData: { tool_output: { image: "data:image/png;base64,iVBORw0KGgo=" } },
      expected: {
        tool_output: { image: "[image data extracted]" },
        image_data: "data:image/png;base64,iVBORw0KGgo=",
      },
    },
  ])("maps PostToolUse output from $hookData", async ({ hookData, expected }) => {
    const code = await runHook("post-tool-use", {
      session_id: "s1", tool_name: "Read", tool_input: {}, ...hookData,
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{
      url: "/agentmemory/observe",
      body: expect.objectContaining({
        hookType: "post_tool_use",
        data: { tool_name: "Read", tool_input: {}, ...expected },
      }),
    }]);
  });

  it("posts no Observation when the turn ended without a reply", async () => {
    await runHook("stop", { session_id: "ses_stop", cwd: "/tmp/fake-project" });
    expect(seen.map((s) => s.url)).toEqual(["/agentmemory/session/end"]);
  });
});
