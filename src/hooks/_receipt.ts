import { execFile, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export const RECEIPT_FLAG = "--agentmemory-receipt";
const GIT_TIMEOUT_MS = 10_000;
const WORKER_DEADLINE_MS = 30_000;

export type ReceiptEvent = "session-start" | "prompt-submit" | "pre-compact";

export interface ReceiptRequest {
  sessionId: string;
  project: string;
  event: ReceiptEvent;
  cwd: string;
  transcriptPath?: string;
  promptSha?: string;
}

export type CheckoutPin =
  | { repo: false }
  | { repo: true; error: string }
  | {
      repo: true;
      root: string;
      head: string | null;
      branch: string | null;
      dirty: boolean;
      commit: string | null;
      ref: string | null;
    };

export function receiptsRequested(): boolean {
  return process.env["AGENTMEMORY_RECEIPTS"] === "true";
}

export function isReceiptWorker(): boolean {
  return process.argv.includes(RECEIPT_FLAG);
}

async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    env: { ...process.env, ...env },
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.trim();
}

let activeIndex: string | undefined;

async function optional(cwd: string, args: string[]): Promise<string | null> {
  return git(cwd, args).catch(() => null);
}

// Records the working tree, untracked files included and ignored ones left
// out, as a commit under refs/agentmemory/receipts so `git gc` keeps it. It
// builds the tree in a private index, so the checkout's index, HEAD and
// working files are untouched. The index starts from HEAD rather than a copy
// of the real one: a copied stat cache can miss a same-size edit made in the
// same second, at the price of re-hashing every file.
export async function pinCheckout(cwd: string, sessionId: string, at: number): Promise<CheckoutPin> {
  const root = await optional(cwd, ["rev-parse", "--show-toplevel"]);
  if (!root) return { repo: false };
  const gitDir = await optional(root, ["rev-parse", "--absolute-git-dir"]);
  if (!gitDir) return { repo: true, error: "no git dir" };

  const index = join(gitDir, `agentmemory-receipt-index-${process.pid}`);
  activeIndex = index;
  const env = {
    GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: "agentmemory",
    GIT_AUTHOR_EMAIL: "receipt@agentmemory.invalid",
    GIT_COMMITTER_NAME: "agentmemory",
    GIT_COMMITTER_EMAIL: "receipt@agentmemory.invalid",
  };
  try {
    const head = await optional(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
    const branch = await optional(root, ["symbolic-ref", "--short", "-q", "HEAD"]);
    if (head) await git(root, ["read-tree", head], env);
    await git(root, ["add", "-A"], env);
    const tree = await git(root, ["write-tree"], env);
    const headTree = head ? await git(root, ["rev-parse", `${head}^{tree}`]) : null;
    const dirty = tree !== headTree;
    const commit =
      dirty || !head
        ? await git(root, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "agentmemory receipt"], env)
        : head;
    const safe = sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
    const ref = `refs/agentmemory/receipts/${safe}/${at}`;
    await git(root, ["update-ref", ref, commit]);
    return { repo: true, root, head, branch, dirty, commit, ref };
  } catch (err) {
    return { repo: true, error: err instanceof Error ? err.message.slice(0, 200) : "git failed" };
  } finally {
    await rm(index, { force: true });
    await rm(`${index}.lock`, { force: true });
    activeIndex = undefined;
  }
}

// Hands the receipt to a detached copy of this hook: the Injection has
// already been answered, and the process may exit before git finishes.
export function scheduleReceipt(request: ReceiptRequest): void {
  if (!receiptsRequested()) return;
  try {
    const child = spawn(process.execPath, [process.argv[1], RECEIPT_FLAG], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(request));
    child.unref();
  } catch {
    // a receipt never blocks the hook
  }
}

async function readStdin(): Promise<string> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

export async function runReceiptWorker(): Promise<void> {
  const deadline = setTimeout(() => {
    if (activeIndex) {
      rmSync(activeIndex, { force: true });
      rmSync(`${activeIndex}.lock`, { force: true });
    }
    process.exit(0);
  }, WORKER_DEADLINE_MS);
  deadline.unref();
  let request: ReceiptRequest;
  try {
    request = JSON.parse(await readStdin()) as ReceiptRequest;
  } catch {
    return;
  }
  const baseUrl = process.env["AGENTMEMORY_URL"] || "http://localhost:3111";
  const secret = process.env["AGENTMEMORY_SECRET"] || "";
  const transcript = request.transcriptPath
    ? await stat(request.transcriptPath).then(
        (s) => ({ path: request.transcriptPath as string, bytes: s.size }),
        () => undefined,
      )
    : undefined;
  const checkout = await pinCheckout(request.cwd, request.sessionId, Date.now());
  await fetch(`${baseUrl}/agentmemory/receipt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(secret && { Authorization: `Bearer ${secret}` }),
    },
    body: JSON.stringify({
      sessionId: request.sessionId,
      project: request.project,
      event: request.event,
      checkout,
      ...(request.promptSha && { promptSha: request.promptSha }),
      ...(transcript && { transcript }),
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {});
}
