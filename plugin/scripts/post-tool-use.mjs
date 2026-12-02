#!/usr/bin/env node
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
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
//#region src/hooks/post-tool-use.ts
hydrateHookEnv();
const REST_URL = process.env["AGENTMEMORY_URL"] || "http://localhost:3111";
const SECRET = process.env["AGENTMEMORY_SECRET"] || "";
function authHeaders() {
	const h = { "Content-Type": "application/json" };
	if (SECRET) h["Authorization"] = `Bearer ${SECRET}`;
	return h;
}
async function main() {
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
	const sessionId = data.session_id || "unknown";
	const toolName = data.tool_name;
	const toolInput = data.tool_input;
	const { imageData, cleanOutput } = extractImageData(data.tool_response ?? data.tool_output);
	const cwd = hookCwd(data) || process.cwd();
	fetch(`${REST_URL}/agentmemory/observe`, {
		method: "POST",
		headers: authHeaders(),
		body: JSON.stringify({
			hookType: "post_tool_use",
			sessionId,
			project: resolveProject(cwd),
			cwd,
			timestamp: (/* @__PURE__ */ new Date()).toISOString(),
			data: {
				...typeof data.agent_id === "string" && data.agent_id.length <= 256 ? { agent_id: data.agent_id } : {},
				...typeof data.agent_type === "string" && data.agent_type.length <= 256 ? { agent_type: data.agent_type } : {},
				tool_name: toolName,
				tool_input: toolInput,
				tool_output: truncate(cleanOutput, 8e3),
				...imageData ? { image_data: imageData } : {}
			}
		}),
		signal: AbortSignal.timeout(3e3)
	}).catch(() => {});
	setTimeout(() => process.exit(0), 500).unref();
}
function isBase64Image(val) {
	return typeof val === "string" && (val.startsWith("data:image/") || val.startsWith("iVBORw0KGgo") || val.startsWith("/9j/"));
}
function extractImageData(output) {
	if (isBase64Image(output)) return {
		imageData: output,
		cleanOutput: "[image data extracted]"
	};
	if (typeof output === "object" && output !== null && !Array.isArray(output)) {
		const obj = output;
		let imageData;
		const clean = {};
		for (const [key, val] of Object.entries(obj)) if (!imageData && isBase64Image(val)) {
			imageData = val;
			clean[key] = "[image data extracted]";
		} else clean[key] = val;
		return {
			imageData,
			cleanOutput: clean
		};
	}
	return {
		imageData: void 0,
		cleanOutput: output
	};
}
function truncate(value, max) {
	if (typeof value === "string" && value.length > max) return value.slice(0, max) + "\n[...truncated]";
	if (typeof value === "object" && value !== null) {
		const str = JSON.stringify(value);
		if (str.length > max) return str.slice(0, max) + "...[truncated]";
		return value;
	}
	return value;
}
main().catch(() => process.exit(0));
//#endregion
export {};

//# sourceMappingURL=post-tool-use.mjs.map