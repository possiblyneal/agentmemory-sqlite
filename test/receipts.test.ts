import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { registerReceiptFunction, noteTrace } from "../src/functions/receipts.js";
import { pinCheckout } from "../src/hooks/_receipt.js";
import { KV } from "../src/state/schema.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

let dir: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

beforeEach(async () => {
  dir = await mkdtemp(join(process.cwd(), "tmp", "receipts-"));
  vi.stubEnv("AGENTMEMORY_DATA_DIR", dir);
  vi.stubEnv("AGENTMEMORY_RECEIPTS", "true");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe("mem::receipt", () => {
  it("is a no-op when disabled", async () => {
    vi.stubEnv("AGENTMEMORY_RECEIPTS", "false");
    const sdk = mockSdk();
    registerReceiptFunction(sdk as never, mockKV() as never);
    const out = await sdk.trigger({ function_id: "mem::receipt", payload: { sessionId: "s", event: "session-start", checkout: {} } });
    expect(out).toEqual({ success: true, skipped: "disabled" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("appends a line with a blob of the project's Memories and the prompt trace", async () => {
    const kv = mockKV() as ReturnType<typeof mockKV> & { count?: (scope: string) => Promise<number> };
    kv.count = async (scope) => (await kv.list(scope)).length;
    await kv.set(KV.memories, "m1", { id: "m1", project: "p", content: "mine" });
    await kv.set(KV.memories, "m2", { id: "m2", project: "other", content: "theirs" });
    const sdk = mockSdk();
    registerReceiptFunction(sdk as never, kv as never);
    noteTrace("s", { query: "q", candidates: ["a"], pool: ["a"], passed: ["a"], injected: ["a"] });
    await sdk.trigger({ function_id: "mem::receipt", payload: { sessionId: "s", project: "p", event: "prompt-submit", checkout: { repo: false } } });
    const line = JSON.parse((await readFile(join(dir, "receipts", "s.ndjson"), "utf8")).trim());
    expect(line.trace.query).toBe("q");
    const blob = JSON.parse(await readFile(join(dir, "receipts", "blobs", `${line.store.snapshots.memories}.json`), "utf8"));
    expect(blob.map((m: { id: string }) => m.id)).toEqual(["m1"]);
  });
});

describe("pinCheckout", () => {
  it("pins uncommitted and untracked work without touching the checkout", async () => {
    const repo = join(dir, "repo");
    git(dir, "init", "-q", repo);
    await writeFile(join(repo, "a.txt"), "1");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "init");
    await writeFile(join(repo, "a.txt"), "2");
    await writeFile(join(repo, "new.txt"), "x");
    const pin = await pinCheckout(repo, "s", 1);
    if (!pin.repo || !("commit" in pin)) throw new Error("expected a pin");
    expect(pin.dirty).toBe(true);
    expect(git(repo, "show", `${pin.commit}:a.txt`)).toBe("2");
    expect(git(repo, "show", `${pin.commit}:new.txt`)).toBe("x");
    expect(git(repo, "status", "--porcelain")).toContain("?? new.txt");
    expect(git(repo, "rev-parse", "refs/agentmemory/receipts/s/1")).toBe(pin.commit);
  });

  it("reports a non-repository", async () => {
    vi.stubEnv("GIT_CEILING_DIRECTORIES", join(dir, ".."));
    expect(await pinCheckout(dir, "s", 1)).toEqual({ repo: false });
  });
});
