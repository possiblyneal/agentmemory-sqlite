import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { __resetEnvFileCache, hydratedKeys, hydrateEnvFromFile } from "../src/hooks/_env.js";
import { defaultUnlessShellSet, sandboxEnv } from "../eval/runner/sandbox.js";

const GRAPH_KEYS = [
  "GRAPH_EXTRACTION_ENABLED",
  "GRAPH_EXTRACTION_BATCH_SIZE",
  "AGENTMEMORY_GRAPH_WEIGHT",
  "AGENTMEMORY_GRAPH_LEG",
];
const KEYS = ["AGENTMEMORY_INJECT_CONTEXT", "AGENTMEMORY_LOCAL_EMBEDDING_MODEL", "AGENTMEMORY_LOCAL_EMBEDDING_DIMENSIONS", ...GRAPH_KEYS];

describe("sandboxEnv", () => {
  it("keeps provider environment out of an archived startup sandbox", () => {
    const env = sandboxEnv("/h", "/s.sqlite", "/m", "local", true, true, true, true);
    expect(env).toMatchObject({ AGENTMEMORY_PROMPT_RERANK: "off", RERANK_ENABLED: "false", AGENTMEMORY_INJECT_CONTEXT: "true" });
    expect(env).not.toHaveProperty("EMBEDDING_PROVIDER");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("AGENTMEMORY_PROMPT_RERANK_URL");
  });

  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("points the model cache outside the per-run HOME", () => {
    const env = sandboxEnv("/sb/instance-3/home", "/sb/instance-3/s.sqlite", "/sb/models", "local", false);
    expect(env.AGENTMEMORY_MODEL_CACHE_DIR).toBe("/sb/models");
    expect(env.HOME).toBe("/sb/instance-3/home");
  });

  it("forwards the shell's local embedding model and dimensions to a run that uses embeddings", () => {
    process.env.AGENTMEMORY_LOCAL_EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";
    process.env.AGENTMEMORY_LOCAL_EMBEDDING_DIMENSIONS = "384";
    const env = sandboxEnv("/h", "/s.sqlite", "/m", "local", false);
    expect(env.AGENTMEMORY_LOCAL_EMBEDDING_MODEL).toBe("Xenova/bge-small-en-v1.5");
    expect(env.AGENTMEMORY_LOCAL_EMBEDDING_DIMENSIONS).toBe("384");
  });

  it("keeps the local embedding model out of a run without embeddings", () => {
    process.env.AGENTMEMORY_LOCAL_EMBEDDING_MODEL = "Xenova/bge-small-en-v1.5";
    const env = sandboxEnv("/h", "/s.sqlite", "/m", "none", false);
    expect(env.AGENTMEMORY_LOCAL_EMBEDDING_MODEL).toBeUndefined();
  });

  it("forwards each graph setting the shell sets and leaves the unset ones absent", () => {
    for (const k of GRAPH_KEYS) delete process.env[k];
    process.env.GRAPH_EXTRACTION_ENABLED = "true";
    process.env.AGENTMEMORY_GRAPH_WEIGHT = "0.4";
    const env = sandboxEnv("/h", "/s.sqlite", "/m", "none", false);
    expect(env.GRAPH_EXTRACTION_ENABLED).toBe("true");
    expect(env.AGENTMEMORY_GRAPH_WEIGHT).toBe("0.4");
    expect("GRAPH_EXTRACTION_BATCH_SIZE" in env).toBe(false);
    expect("AGENTMEMORY_GRAPH_LEG" in env).toBe(false);
    process.env.GRAPH_EXTRACTION_BATCH_SIZE = "8";
    process.env.AGENTMEMORY_GRAPH_LEG = "on";
    const all = sandboxEnv("/h", "/s.sqlite", "/m", "none", false);
    expect(all.GRAPH_EXTRACTION_BATCH_SIZE).toBe("8");
    expect(all.AGENTMEMORY_GRAPH_LEG).toBe("on");
  });

  describe("with a ~/.agentmemory/.env hydrated into process.env", () => {
    const home = process.env.HOME;
    let fakeHome = "";
    afterEach(() => {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
      __resetEnvFileCache();
      hydratedKeys.clear();
      rmSync(fakeHome, { recursive: true, force: true });
    });

    it("leaves out a setting only the .env gave and forwards the one the shell set", () => {
      fakeHome = mkdtempSync(join(process.cwd(), "tmp", "sandbox-env-"));
      mkdirSync(join(fakeHome, ".agentmemory"));
      writeFileSync(
        join(fakeHome, ".agentmemory", ".env"),
        "GRAPH_EXTRACTION_ENABLED=true\nAGENTMEMORY_GRAPH_WEIGHT=0.9\nAGENTMEMORY_LOCAL_EMBEDDING_MODEL=live/model\n",
      );
      process.env.HOME = fakeHome;
      __resetEnvFileCache();
      for (const k of KEYS) delete process.env[k];
      process.env.AGENTMEMORY_GRAPH_WEIGHT = "0.4";
      hydrateEnvFromFile((current) => current === undefined);
      expect(process.env.GRAPH_EXTRACTION_ENABLED).toBe("true");

      const env = sandboxEnv("/h", "/s.sqlite", "/m", "local", false);
      expect("GRAPH_EXTRACTION_ENABLED" in env).toBe(false);
      expect("AGENTMEMORY_LOCAL_EMBEDDING_MODEL" in env).toBe(false);
      expect(env.AGENTMEMORY_GRAPH_WEIGHT).toBe("0.4");
    });

    it("forwards a runner default over a value only the .env gave", () => {
      fakeHome = mkdtempSync(join(process.cwd(), "tmp", "sandbox-env-"));
      mkdirSync(join(fakeHome, ".agentmemory"));
      writeFileSync(join(fakeHome, ".agentmemory", ".env"), "AGENTMEMORY_INJECT_CONTEXT=false\n");
      process.env.HOME = fakeHome;
      __resetEnvFileCache();
      for (const k of KEYS) delete process.env[k];
      hydrateEnvFromFile((current) => current === undefined);

      defaultUnlessShellSet("AGENTMEMORY_INJECT_CONTEXT", "true");
      expect(sandboxEnv("/h", "/s.sqlite", "/m", "none", false).AGENTMEMORY_INJECT_CONTEXT).toBe("true");

      process.env.AGENTMEMORY_INJECT_CONTEXT = "false";
      defaultUnlessShellSet("AGENTMEMORY_INJECT_CONTEXT", "true");
      expect(process.env.AGENTMEMORY_INJECT_CONTEXT).toBe("false");
    });
  });
});
