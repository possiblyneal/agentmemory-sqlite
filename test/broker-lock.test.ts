import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve("scripts/broker-lock.sh");

const STUB = `#!/usr/bin/env bash
name=$(basename "$0")
line="\${STUB_REMOTE:+remote }$name $*"
echo "$line" >> "$STUB_LOG"
if [[ -n "\${STUB_FAIL:-}" && $line =~ $STUB_FAIL ]]; then exit 1; fi
case "$name" in
  sudo) exec "$@" ;;
  ssh) shift; STUB_REMOTE=1 exec bash -c "$*" ;;
  ip) echo "$4 via 10.0.0.1 dev eth0 src 10.0.0.50 uid 1000" ;;
  nft)
    if [[ $1 == -f ]]; then cat >> "$STUB_LOG.nft"; fi
    if [[ $1 == list ]]; then [[ -n "\${STUB_TABLE:-}" ]] || exit 1; echo "  reject"; fi ;;
esac
exit 0
`;

let root: string;
let log: string;
let runtimeDir: string;

function run(args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
      HOME: join(root, "home"),
      XDG_RUNTIME_DIR: runtimeDir,
      STUB_LOG: log,
      ...env,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  const rulesets = existsSync(`${log}.nft`) ? readFileSync(`${log}.nft`, "utf8") : "";
  return { status: result.status, stderr: result.stderr, calls, rulesets };
}

const dropIn = () => join(runtimeDir, "systemd/user/agentmemory.service.d/eval-lock.conf");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "broker-lock-"));
  log = join(root, "calls.log");
  runtimeDir = join(root, "run");
  mkdirSync(join(root, "bin"));
  for (const name of ["ssh", "sudo", "nft", "systemctl", "systemd-run", "ip"]) {
    writeFileSync(join(root, "bin", name), STUB);
    chmodSync(join(root, "bin", name), 0o755);
  }
  mkdirSync(join(root, "home/.agentmemory"), { recursive: true });
  writeFileSync(join(root, "home/.agentmemory/.env"), "OPENAI_BASE_URL=http://10.0.0.13:4010/v1\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("broker-lock.sh on", () => {
  it.each(["12h", "0", "1.5"])("refuses HOURS %s before touching either host", (hours) => {
    const { status, calls } = run(["on", hours]);
    expect(status).toBe(2);
    expect(calls.filter((c) => !c.startsWith("ip "))).toEqual([]);
  });

  it("arms a collected expiry on both hosts after clearing a failed one", () => {
    const { status, calls } = run(["on", "3"]);
    expect(status).toBe(0);
    for (const host of ["remote ", ""]) {
      const arm = calls.findIndex((c) => c.startsWith(`${host}systemd-run`));
      expect(calls[arm]).toContain("--collect --unit=eval-lock-expiry --on-active=3h");
      const reset = calls.findIndex((c) => c.startsWith(`${host}systemctl reset-failed eval-lock-expiry.service`));
      expect(reset).toBeGreaterThanOrEqual(0);
      expect(reset).toBeLessThan(arm);
    }
  });

  it("re-applies the local rule when the live daemon restarts, from a copy that outlives the checkout", () => {
    run(["on", "3"]);
    const copy = join(runtimeDir, "eval-lock/broker-lock.sh");
    expect(readFileSync(dropIn(), "utf8")).toBe(`[Service]\nExecStartPost=-${copy} relock-local\n`);
    expect(readFileSync(copy, "utf8")).toBe(readFileSync(SCRIPT, "utf8"));
  });

  it("unlocks both hosts when arming the expiry fails", () => {
    const { status, calls } = run(["on"], { STUB_FAIL: "^systemd-run .*--collect" });
    expect(status).toBe(1);
    const failed = calls.findIndex((c) => c.startsWith("systemd-run"));
    const after = calls.slice(failed + 1);
    expect(after).toContain("remote nft delete table inet eval_lock");
    expect(after).toContain("nft delete table inet eval_lock");
    expect(existsSync(dropIn())).toBe(false);
  });
});

describe("broker-lock.sh relock-local", () => {
  it("replaces the local rule in one transaction that cannot recreate a deleted table", () => {
    const { status, calls, rulesets } = run(["relock-local"], { STUB_TABLE: "1" });
    expect(status).toBe(0);
    expect(calls).toContain("nft -f -");
    expect(rulesets).toMatch(/^flush chain inet eval_lock output\nadd rule inet eval_lock output ip daddr 10\.0\.0\.13 .* reject with tcp reset\n$/);
  });

  it("does nothing once the lock is lifted or expired", () => {
    const { status, calls } = run(["relock-local"]);
    expect(status).toBe(0);
    expect(calls).not.toContain("nft -f -");
  });
});

describe("broker-lock.sh off", () => {
  it("removes the restart hook", () => {
    run(["on", "3"]);
    expect(existsSync(dropIn())).toBe(true);
    run(["off"]);
    expect(existsSync(dropIn())).toBe(false);
    expect(existsSync(join(runtimeDir, "eval-lock/broker-lock.sh"))).toBe(false);
  });

  it("removes the restart hook before deleting either table", () => {
    run(["on", "3"]);
    rmSync(log);
    const { calls } = run(["off"]);
    const reload = calls.findIndex((c) => c === "systemctl --user daemon-reload");
    expect(reload).toBeGreaterThanOrEqual(0);
    expect(reload).toBeLessThan(calls.findIndex((c) => c.includes("nft delete table")));
  });

  it("deletes both tables even if removing the restart hook fails", () => {
    mkdirSync(dropIn(), { recursive: true });
    const { calls } = run(["off"]);
    expect(calls).toContain("remote nft delete table inet eval_lock");
    expect(calls).toContain("nft delete table inet eval_lock");
  });
});
