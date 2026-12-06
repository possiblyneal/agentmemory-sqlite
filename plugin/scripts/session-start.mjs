#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { execFile, execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { promisify } from "node:util";
//#region src/hooks/_env.ts
function parseEnvFile(content) {
	const vars = {};
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eqIdx = trimmed.indexOf("=");
		if (eqIdx === -1) continue;
		const key = trimmed.slice(0, eqIdx).trim();
		let val = trimmed.slice(eqIdx + 1).trim();
		const quoteChar = val[0] === "\"" || val[0] === "'" ? val[0] : "";
		if (quoteChar) {
			const closeIdx = val.indexOf(quoteChar, 1);
			if (closeIdx !== -1) val = val.slice(1, closeIdx);
		} else {
			const hashIdx = val.indexOf(" #");
			if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
		}
		vars[key] = val;
	}
	return vars;
}
function envFilePath() {
	return join(homedir(), ".agentmemory", ".env");
}
function readEnvFile() {
	try {
		return parseEnvFile(readFileSync(envFilePath(), "utf-8"));
	} catch (err) {
		if (err.code === "ENOENT") return {};
		throw err;
	}
}
let envFileCache;
function loadEnvFile() {
	const path = envFilePath();
	if (envFileCache?.path === path) return envFileCache.vars;
	const vars = readEnvFile();
	envFileCache = {
		path,
		vars
	};
	return vars;
}
const NOT_HYDRATED = new Set(["CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
const hydratedKeys = /* @__PURE__ */ new Set();
function hydrateEnvFromFile(isUnset) {
	for (const [key, value] of Object.entries(loadEnvFile())) {
		if (NOT_HYDRATED.has(key)) continue;
		if (!isUnset(process.env[key])) continue;
		process.env[key] = value;
		hydratedKeys.add(key);
	}
}
function hydrateHookEnv() {
	try {
		hydrateEnvFromFile((current) => current === void 0);
	} catch {}
}
//#endregion
//#region src/hooks/sdk-guard.ts
/**
* Skip guard shared by every hook script.
*
* Two kinds of Session never reach agentmemory:
*
*   1. agentmemory's own summarize/compress calls. The agent-sdk provider
*      sets AGENTMEMORY_SDK_CHILD=1 before it spawns `query()`, and the
*      child inherits it. Capturing that child would summarize it through
*      the same provider and recurse without bound (#149 follow-up). This
*      skip is unconditional.
*   2. Headless Sessions: any CLAUDE_CODE_ENTRYPOINT starting "sdk-", which
*      today is `claude -p` ("sdk-cli"), the TS Agent SDK ("sdk-ts") and
*      the Python Agent SDK ("sdk-py"). These are almost always scripted
*      batches whose summaries are noise, and a batch of thousands
*      saturates the summarizing LLM. Set AGENTMEMORY_CAPTURE_HEADLESS=1
*      to capture them.
*
* Claude Code puts the entrypoint in the hook's environment, never in the
* stdin payload.
*/
function shouldSkipSession() {
	if (process.env["AGENTMEMORY_SDK_CHILD"] === "1") return true;
	if (process.env["AGENTMEMORY_CAPTURE_HEADLESS"] === "1") return false;
	return process.env["CLAUDE_CODE_ENTRYPOINT"]?.startsWith("sdk-") ?? false;
}
//#endregion
//#region src/hooks/_project.ts
function projectNamesPath() {
	return join(homedir(), ".agentmemory", "project-names.json");
}
function remoteUrl(dir) {
	try {
		return execSync("git config --get remote.origin.url", {
			cwd: dir,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			timeout: 500
		}).toString().trim().replace(/\.git$/, "");
	} catch {
		return "";
	}
}
function disambiguate(name, commonDir, dir) {
	const identity = remoteUrl(dir) || commonDir;
	try {
		const path = projectNamesPath();
		let claims = {};
		try {
			claims = JSON.parse(readFileSync(path, "utf-8"));
		} catch {}
		if (!(name in claims)) {
			mkdirSync(dirname(path), { recursive: true });
			const staged = `${path}.${process.pid}`;
			writeFileSync(staged, JSON.stringify({
				...claims,
				[name]: identity
			}));
			renameSync(staged, path);
			return name;
		}
		if (claims[name] === identity) return name;
		return `${name}-${createHash("sha1").update(identity).digest("hex").slice(0, 6)}`;
	} catch {
		return name;
	}
}
function resolveProject(cwd) {
	const explicit = process.env["AGENTMEMORY_PROJECT_NAME"];
	if (explicit && explicit.trim()) return explicit.trim();
	return resolveGitProject(cwd && cwd.trim() ? cwd : process.cwd());
}
function bareRepoName(commonDir) {
	const name = basename(commonDir);
	if (name === ".bare") return basename(dirname(commonDir));
	return name.replace(/\.git$/, "");
}
function resolveGitProject(dir) {
	try {
		const [commonDir, top] = execSync("git rev-parse --git-common-dir --show-toplevel", {
			cwd: dir,
			stdio: [
				"ignore",
				"pipe",
				"ignore"
			],
			timeout: 500
		}).toString().trim().split("\n");
		if (commonDir && basename(commonDir) === ".git") return disambiguate(basename(dirname(resolve(dir, commonDir))), resolve(dir, commonDir), dir);
		if (top && commonDir && resolve(dir, commonDir) !== resolve(top, ".git")) {
			const bare = resolve(dir, commonDir);
			if (!bare.split(/[\\/]/).includes("modules")) return disambiguate(bareRepoName(bare), bare, dir);
		}
		if (top) return disambiguate(basename(top), resolve(dir, commonDir || top), dir);
	} catch {}
	return basename(dir);
}
function hookCwd(data) {
	if (!data || typeof data !== "object") return void 0;
	if (typeof data.cwd === "string" && data.cwd.trim()) return data.cwd;
	const projectDir = process.env["CLAUDE_PROJECT_DIR"];
	if (projectDir && projectDir.trim()) return projectDir;
}
//#endregion
//#region src/hooks/_missed-injection.ts
const INJECT_TIMEOUT_MS = 2500;
const MAX_BYTES = 256 * 1024;
const KEEP_ENTRIES = 1e3;
function missedInjectionsPath() {
	return join(homedir(), ".agentmemory", "missed-injections.jsonl");
}
function missReason(err) {
	return err instanceof Error && err.name === "TimeoutError" ? "timeout" : "connection";
}
function recordMissedInjection(hook, reason) {
	try {
		const path = missedInjectionsPath();
		mkdirSync(join(homedir(), ".agentmemory"), { recursive: true });
		const entry = {
			at: (/* @__PURE__ */ new Date()).toISOString(),
			hook,
			reason
		};
		appendFileSync(path, JSON.stringify(entry) + "\n");
		if (statSync(path).size > MAX_BYTES) writeFileSync(path, readFileSync(path, "utf-8").trimEnd().split("\n").slice(-KEEP_ENTRIES).join("\n") + "\n");
	} catch {}
}
//#endregion
//#region src/hooks/_receipt.ts
const run = promisify(execFile);
const RECEIPT_FLAG = "--agentmemory-receipt";
const GIT_TIMEOUT_MS = 1e4;
const WORKER_DEADLINE_MS = 3e4;
function receiptsRequested() {
	return process.env["AGENTMEMORY_RECEIPTS"] === "true";
}
function isReceiptWorker() {
	return process.argv.includes(RECEIPT_FLAG);
}
async function git(cwd, args, env = {}) {
	const { stdout } = await run("git", args, {
		cwd,
		env: {
			...process.env,
			...env
		},
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: 16 * 1024 * 1024
	});
	return stdout.trim();
}
let activeIndex;
async function optional(cwd, args) {
	return git(cwd, args).catch(() => null);
}
async function pinCheckout(cwd, sessionId, at) {
	const root = await optional(cwd, ["rev-parse", "--show-toplevel"]);
	if (!root) return { repo: false };
	const gitDir = await optional(root, ["rev-parse", "--absolute-git-dir"]);
	if (!gitDir) return {
		repo: true,
		error: "no git dir"
	};
	const index = join(gitDir, `agentmemory-receipt-index-${process.pid}`);
	activeIndex = index;
	const env = {
		GIT_INDEX_FILE: index,
		GIT_AUTHOR_NAME: "agentmemory",
		GIT_AUTHOR_EMAIL: "receipt@agentmemory.invalid",
		GIT_COMMITTER_NAME: "agentmemory",
		GIT_COMMITTER_EMAIL: "receipt@agentmemory.invalid"
	};
	try {
		const head = await optional(root, [
			"rev-parse",
			"--verify",
			"HEAD^{commit}"
		]);
		const branch = await optional(root, [
			"symbolic-ref",
			"--short",
			"-q",
			"HEAD"
		]);
		if (head) await git(root, ["read-tree", head], env);
		await git(root, ["add", "-A"], env);
		const tree = await git(root, ["write-tree"], env);
		const dirty = tree !== (head ? await git(root, ["rev-parse", `${head}^{tree}`]) : null);
		const commit = dirty || !head ? await git(root, [
			"commit-tree",
			tree,
			...head ? ["-p", head] : [],
			"-m",
			"agentmemory receipt"
		], env) : head;
		const ref = `refs/agentmemory/receipts/${sessionId.replace(/[^A-Za-z0-9._-]/g, "_")}/${at}`;
		await git(root, [
			"update-ref",
			ref,
			commit
		]);
		return {
			repo: true,
			root,
			head,
			branch,
			dirty,
			commit,
			ref
		};
	} catch (err) {
		return {
			repo: true,
			error: err instanceof Error ? err.message.slice(0, 200) : "git failed"
		};
	} finally {
		await rm(index, { force: true });
		await rm(`${index}.lock`, { force: true });
		activeIndex = void 0;
	}
}
function scheduleReceipt(request) {
	if (!receiptsRequested()) return;
	try {
		const child = spawn(process.execPath, [process.argv[1], RECEIPT_FLAG], {
			detached: true,
			stdio: [
				"pipe",
				"ignore",
				"ignore"
			]
		});
		child.on("error", () => {});
		child.stdin?.on("error", () => {});
		child.stdin?.end(JSON.stringify(request));
		child.unref();
	} catch {}
}
async function readStdin() {
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	return input;
}
async function runReceiptWorker() {
	setTimeout(() => {
		if (activeIndex) {
			rmSync(activeIndex, { force: true });
			rmSync(`${activeIndex}.lock`, { force: true });
		}
		process.exit(0);
	}, WORKER_DEADLINE_MS).unref();
	let request;
	try {
		request = JSON.parse(await readStdin());
	} catch {
		return;
	}
	const baseUrl = process.env["AGENTMEMORY_URL"] || "http://localhost:3111";
	const secret = process.env["AGENTMEMORY_SECRET"] || "";
	const transcript = request.transcriptPath ? await stat(request.transcriptPath).then((s) => ({
		path: request.transcriptPath,
		bytes: s.size
	}), () => void 0) : void 0;
	const checkout = await pinCheckout(request.cwd, request.sessionId, Date.now());
	await fetch(`${baseUrl}/agentmemory/receipt`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...secret && { Authorization: `Bearer ${secret}` }
		},
		body: JSON.stringify({
			sessionId: request.sessionId,
			project: request.project,
			event: request.event,
			checkout,
			...request.promptSha && { promptSha: request.promptSha },
			...transcript && { transcript }
		}),
		signal: AbortSignal.timeout(1e4)
	}).catch(() => {});
}
//#endregion
//#region src/hooks/session-start.ts
hydrateHookEnv();
const INJECT_CONTEXT = process.env["AGENTMEMORY_INJECT_CONTEXT"] === "true";
const REST_URL = process.env["AGENTMEMORY_URL"] || "http://localhost:3111";
const SECRET = process.env["AGENTMEMORY_SECRET"] || "";
const REGISTER_TIMEOUT_MS = 800;
function authHeaders() {
	const h = { "Content-Type": "application/json" };
	if (SECRET) h["Authorization"] = `Bearer ${SECRET}`;
	return h;
}
function contextPayload(data, context) {
	if (data.prompt_id !== void 0) return JSON.stringify({ hookSpecificOutput: {
		hookEventName: "SessionStart",
		additionalContext: context
	} });
	return context;
}
async function main() {
	if (isReceiptWorker()) return runReceiptWorker();
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	let data;
	try {
		data = JSON.parse(input);
	} catch {
		return;
	}
	if (!data || typeof data !== "object") return;
	if (shouldSkipSession()) return;
	if (typeof data.agent_id === "string" && data.agent_id) return;
	const sessionId = data.session_id || `ses_${Date.now().toString(36)}`;
	const cwd = hookCwd(data) || process.cwd();
	const project = resolveProject(cwd);
	const url = `${REST_URL}/agentmemory/session/start`;
	const init = {
		method: "POST",
		headers: authHeaders(),
		body: JSON.stringify({
			sessionId,
			project,
			cwd
		})
	};
	if (!INJECT_CONTEXT) {
		fetch(url, {
			...init,
			signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS)
		}).catch(() => {});
		scheduleReceipt({
			sessionId,
			project,
			event: "session-start",
			cwd,
			transcriptPath: typeof data.transcript_path === "string" ? data.transcript_path : void 0
		});
		return;
	}
	try {
		const res = await fetch(url, {
			...init,
			signal: AbortSignal.timeout(INJECT_TIMEOUT_MS)
		});
		if (res.ok) {
			const result = await res.json();
			if (result.context) process.stdout.write(contextPayload(data, result.context));
		} else recordMissedInjection("session-start", `http_${res.status}`);
	} catch (err) {
		recordMissedInjection("session-start", missReason(err));
	}
	scheduleReceipt({
		sessionId,
		project,
		event: "session-start",
		cwd,
		transcriptPath: typeof data.transcript_path === "string" ? data.transcript_path : void 0
	});
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=session-start.mjs.map