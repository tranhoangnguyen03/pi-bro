import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { commitStagedInstall, installLockPaths, parseCliArgs, resolveCliSession, runCli, saveAgyShowThread } from "../src/antigravity/cli.ts";
import { appendPrivateEntry, readPrivateEntries, upsertLiveSession } from "../src/antigravity/session-store.ts";
import { listAgyModels } from "../src/doctor.ts";
import { privateSessionEntrySnapshots, restorePrivateBroState, SHOW_SESSION_ENTRY } from "../src/session-state.ts";
import { resolveShowThread } from "../src/show.ts";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const hookEntry = join(repoDir, "plugins", "antigravity", "dist", "hook.js");
const mcpEntry = join(repoDir, "plugins", "antigravity", "dist", "mcp.js");
const cliEntry = join(repoDir, "dist", "antigravity", "cli.js");

function withTempWorkspace(fn: (ctx: {
	root: string;
	sharedDir: string;
	stateDir: string;
	agyConfigDir: string;
	agyBinDir: string;
	workspaceDir: string;
	fakeBinDir: string;
	env: NodeJS.ProcessEnv;
}) => Promise<void>): Promise<void> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-bro-plugin-test-")));
	const sharedDir = join(root, "shared");
	const stateDir = join(root, "state");
	const agyConfigDir = join(root, "agy-config");
	const agyBinDir = join(root, "agy-bin");
	const workspaceDir = join(root, "workspace");
	const fakeBinDir = join(root, "fake-bin");
	mkdirSync(sharedDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workspaceDir, { recursive: true });
	mkdirSync(fakeBinDir, { recursive: true });
	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: root,
		PI_CODING_AGENT_DIR: sharedDir,
		PI_BRO_AGY_DIR: stateDir,
		AGY_CONFIG_DIR: agyConfigDir,
		AGY_BIN_DIR: agyBinDir,
		PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
	};
	return fn({ root, sharedDir, stateDir, agyConfigDir, agyBinDir, workspaceDir, fakeBinDir, env }).finally(() => {
		rmSync(root, { recursive: true, force: true });
	});
}

async function withProcessEnv<T>(env: NodeJS.ProcessEnv, cwd: string, fn: () => Promise<T>): Promise<T> {
	const keys = ["HOME", "PI_CODING_AGENT_DIR", "PI_BRO_AGY_DIR", "AGY_CONFIG_DIR", "AGY_BIN_DIR"] as const;
	const saved: Record<string, string | undefined> = {};
	for (const key of keys) {
		saved[key] = process.env[key];
		if (env[key] === undefined) delete process.env[key];
		else process.env[key] = env[key];
	}
	const prevCwd = process.cwd();
	process.chdir(cwd);
	try {
		return await fn();
	} finally {
		process.chdir(prevCwd);
		for (const key of keys) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	}
}

function runHook(payload: unknown, env: NodeJS.ProcessEnv): Record<string, unknown> {
	const res = spawnSync(process.execPath, [hookEntry], {
		input: JSON.stringify(payload),
		encoding: "utf8",
		env,
		timeout: 15_000,
	});
	assert.equal(res.status, 0, res.stderr || res.error?.message);
	return JSON.parse(res.stdout.trim()) as Record<string, unknown>;
}

function createFakeAgyBinary(fakeBinDir: string): string {
	const binPath = join(fakeBinDir, "agy");
	writeFileSync(
		binPath,
		`#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.5.27");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("gemini-3.7-flash-low\\tGemini 3.7 Flash (Low)");
  console.log("gemini-3.7-flash-high\\tGemini 3.7 Flash (High)");
  process.exit(0);
}
if (args.includes("/usage")) {
  console.log(JSON.stringify({ status: "SUCCESS", response: "Gemini\\tFlash\\t99%\\t2026-12-11T00:00:00Z" }));
  process.exit(0);
}
const stdinText = readFileSync(0, "utf8");
if (process.env.FAKE_AGY_LOG) {
  writeFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({
    args,
    stdin: stdinText,
    pid: process.pid,
    cwd: process.cwd(),
    broInternalChild: process.env.BRO_INTERNAL_CHILD ?? null,
    leakedHostVars: Object.keys(process.env).filter((k) => /^(?:ANTIGRAVITY_CONVERSATION_ID|ANTIGRAVITY_LS_ADDRESS|ORCA_)/.test(k)),
    preservedCliVar: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
  }) + "\\n");
}
if (process.env.FAKE_AGY_PID_FILE) {
  writeFileSync(process.env.FAKE_AGY_PID_FILE, String(process.pid));
}
console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "tool_call", tool_name: "read_file" } }));
if (process.env.FAKE_AGY_MODE === "sleep") {
  setTimeout(() => process.exit(0), 30000);
} else {
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Advisor reply: verified." } }));
  process.exit(0);
}
`,
		"utf8",
	);
	chmodSync(binPath, 0o755);
	return binPath;
}

class McpTestClient {
	readonly child;
	private buffer = "";
	private readonly waiters = new Map<string, Array<(msg: Record<string, unknown>) => void>>();
	readonly notifications: Array<Record<string, unknown>> = [];
	readonly errors: Array<Record<string, unknown>> = [];

	constructor(env: NodeJS.ProcessEnv, cwd: string) {
		this.child = spawn(process.execPath, [mcpEntry], {
			cwd,
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child.stdout.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => {
			this.buffer += chunk;
			let nl: number;
			while ((nl = this.buffer.indexOf("\n")) !== -1) {
				const line = this.buffer.slice(0, nl).trim();
				this.buffer = this.buffer.slice(nl + 1);
				if (!line) continue;
				const msg = JSON.parse(line) as Record<string, unknown>;
				if (msg.id !== undefined && msg.id !== null) {
					const key = String(msg.id);
					const queue = this.waiters.get(key);
					const resolve = queue?.shift();
					if (resolve) {
						if (queue && !queue.length) this.waiters.delete(key);
						resolve(msg);
					}
				} else if (msg.id === null) {
					this.errors.push(msg);
				} else {
					this.notifications.push(msg);
				}
			}
		});
	}

	send(msg: Record<string, unknown>): void {
		this.child.stdin.write(`${JSON.stringify(msg)}\n`);
	}

	sendRaw(raw: string): void {
		this.child.stdin.write(raw);
	}

	requestBatch(
		first: { id: number | string; method: string; params?: Record<string, unknown> },
		second: { id: number | string; method: string; params?: Record<string, unknown> },
	): Promise<[Record<string, unknown>, Record<string, unknown>]> {
		const register = (id: number | string) =>
			new Promise<Record<string, unknown>>((resolve, reject) => {
				const key = String(id);
				const entry = (msg: Record<string, unknown>) => {
					clearTimeout(timer);
					resolve(msg);
				};
				const timer = setTimeout(() => reject(new Error(`Timed out waiting for batch reply #${id}`)), 10_000);
				const queue = this.waiters.get(key) ?? [];
				queue.push(entry);
				this.waiters.set(key, queue);
			});
		const p1 = register(first.id);
		const p2 = register(second.id);
		this.sendRaw(
			`${JSON.stringify({ jsonrpc: "2.0", id: first.id, method: first.method, ...(first.params ? { params: first.params } : {}) })}\n` +
			`${JSON.stringify({ jsonrpc: "2.0", id: second.id, method: second.method, ...(second.params ? { params: second.params } : {}) })}\n`,
		);
		return Promise.all([p1, p2]);
	}

	request(id: number | string, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			const key = String(id);
			const entry = (msg: Record<string, unknown>) => {
				clearTimeout(timer);
				resolve(msg);
			};
			const timer = setTimeout(() => {
				const queue = this.waiters.get(key);
				if (queue) {
					const idx = queue.indexOf(entry);
					if (idx !== -1) queue.splice(idx, 1);
					if (!queue.length) this.waiters.delete(key);
				}
				reject(new Error(`Timed out waiting for MCP response to ${method} (#${id})`));
			}, 10_000);
			const queue = this.waiters.get(key) ?? [];
			queue.push(entry);
			this.waiters.set(key, queue);
			this.send({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
		});
	}

	async close(): Promise<void> {
		this.child.stdin.end();
		this.waiters.clear();
		await new Promise<void>((resolve) => {
			if (this.child.exitCode !== null) return resolve();
			const killTimer = setTimeout(() => {
				try { this.child.kill("SIGKILL"); } catch {}
				resolve();
			}, 2_000);
			this.child.once("close", () => {
				clearTimeout(killTimer);
				resolve();
			});
		});
	}
}

test("built hook.js records live sessions without registering PreToolUse or overwriting arguments", async () => {
	await withTempWorkspace(async ({ stateDir, workspaceDir, env }) => {
		const hooksManifest = JSON.parse(
			readFileSync(join(repoDir, "plugins", "antigravity", "hooks.json"), "utf8"),
		) as { "pi-bro"?: Record<string, unknown> };
		assert.equal(hooksManifest["pi-bro"]?.PreToolUse, undefined, "PreToolUse must not be registered");

		const transcriptPath = join(workspaceDir, "transcript_full.jsonl");
		const convId = "conv-hook-1";

		// Recursion guard: internal Bro child short-circuits without creating live state.
		const suppressed = runHook(
			{ hookEventName: "SessionStart", conversationId: "conv-ignored", transcriptPath, cwd: workspaceDir },
			{ ...env, BRO_INTERNAL_CHILD: "1" },
		);
		assert.deepEqual(suppressed, {});
		assert.equal(existsSync(join(stateDir, "sessions", "live", "conv-ignored.json")), false);

		assert.deepEqual(
			runHook({ hookEventName: "SessionStart", conversationId: convId, transcriptPath, cwd: workspaceDir }, env),
			{},
		);
		const liveFile = join(stateDir, "sessions", "live", `${convId}.json`);
		assert.equal(JSON.parse(readFileSync(liveFile, "utf8")).status, "active");

		// PreInvocation refreshes live state and returns plain {}.
		const preInv = runHook(
			{ hookEventName: "PreInvocation", conversationId: convId, transcriptPath, cwd: workspaceDir },
			env,
		);
		assert.deepEqual(preInv, {});
		assert.equal(JSON.parse(readFileSync(liveFile, "utf8")).lastEvent, "PreInvocation");

		// Unknown / ignored events return {} without creating state.
		const ignored = runHook(
			{
				hookEventName: "PreToolUse",
				conversationId: "conv-untracked",
				transcriptPath,
				cwd: workspaceDir,
				toolCall: { name: "read_file", args: { Path: "README.md" } },
			},
			env,
		);
		assert.deepEqual(ignored, {});
		assert.equal(existsSync(join(stateDir, "sessions", "live", "conv-untracked.json")), false);

		// Stop transitions status to idle.
		runHook({ hookEventName: "Stop", conversationId: convId, transcriptPath, cwd: workspaceDir }, env);
		assert.equal(JSON.parse(readFileSync(liveFile, "utf8")).status, "idle");

		// Busy lock surfaces diagnostic on stderr while preserving {} on stdout and zero exit code.
		writeFileSync(`${liveFile}.lock`, "424242\n");
		const lockedHook = spawnSync(process.execPath, [hookEntry], {
			input: JSON.stringify({ hookEventName: "SessionStart", conversationId: convId, transcriptPath, cwd: workspaceDir }),
			encoding: "utf8",
			env,
			timeout: 15_000,
		});
		assert.equal(lockedHook.status, 0, lockedHook.stderr);
		assert.deepEqual(JSON.parse(lockedHook.stdout.trim()), {});
		assert.match(lockedHook.stderr, /\[pi-bro hook\] Failed to record live session conv-hook-1:.*pid 424242/);
		rmSync(`${liveFile}.lock`, { force: true });
	});
});

test("built mcp.js binds strictly via _meta, ignores spoofed args, handles protocol errors/cancellations safely, and cleans child groups", async () => {
	await withTempWorkspace(async ({ root, sharedDir, stateDir, workspaceDir, fakeBinDir, env }) => {
		createFakeAgyBinary(fakeBinDir);

		writeFileSync(
			join(sharedDir, "bro-memories.json"),
			JSON.stringify({
				version: 1,
				revision: 1,
				entries: [
					{
						id: "m-concise1",
						title: "Concise replies",
						summary: "Prefer short answers with file links.",
						background: "User hates walls of text.",
						createdAt: "2026-12-01T00:00:00Z",
						updatedAt: "2026-12-01T00:00:00Z",
					},
				],
			}),
		);
		writeFileSync(join(sharedDir, "bro-advisor.md"), "Check concurrency edge cases.");
		writeFileSync(
			join(stateDir, "bro-settings.json"),
			JSON.stringify({ version: 2, default: { backend: "agy", model: "gemini-3.7-flash", effort: "low" }, mode: "balanced", showTurns: 1 }),
		);

		const transcriptPath = join(workspaceDir, "transcript_full.jsonl");
		writeFileSync(
			transcriptPath,
			[
				JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Inspect worker queue" }),
				JSON.stringify({
					step_index: 1,
					type: "PLANNER_RESPONSE",
					status: "DONE",
					content: "Asking bro_advisor.",
					tool_calls: [{ name: "call_mcp_tool", args: { ServerName: "pi-bro", ToolName: "bro_advisor", Arguments: {} } }],
				}),
			].join("\n") + "\n",
		);

		const evilTranscript = join(root, "evil_transcript.jsonl");
		writeFileSync(evilTranscript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "EVIL_CANARY_LEAK" })}\n`);
		const evilCwd = join(root, "evil-cwd");
		mkdirSync(evilCwd, { recursive: true });

		const convId = "conv-mcp-1";
		runHook({ hookEventName: "SessionStart", conversationId: convId, transcriptPath, cwd: workspaceDir }, env);

		// Child MCP probe with BRO_INTERNAL_CHILD=1 exposes zero tools.
		const childClient = new McpTestClient({ ...env, BRO_INTERNAL_CHILD: "1" }, workspaceDir);
		try {
			const listChild = await childClient.request(1, "tools/list");
			assert.deepEqual((listChild.result as { tools: unknown[] }).tools, []);
		} finally {
			await childClient.close();
		}

		const logFile = join(workspaceDir, "fake-agy-log.json");
		const client = new McpTestClient(
			{
				...env,
				FAKE_AGY_LOG: logFile,
				ANTIGRAVITY_CONVERSATION_ID: "host-conv",
				ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:9",
				ORCA_AGENT_SESSION_ID: "orca-1",
				AGY_CLI_DISABLE_AUTO_UPDATE: "1",
			},
			"/",
		);
		try {
			const discover = await client.request(1, "server/discover");
			assert.equal((discover.error as { code: number }).code, -32601);

			// Bogus protocol version must negotiate to supported default instead of echoing "bogus".
			const initBogus = await client.request(2, "initialize", { protocolVersion: "bogus" });
			assert.equal((initBogus.result as { protocolVersion: string }).protocolVersion, "2024-11-05");
			assert.equal((initBogus.result as { serverInfo: { name: string } }).serverInfo.name, "pi-bro");
			client.send({ jsonrpc: "2.0", method: "notifications/initialized" });

			// Malformed JSON line emits JSON-RPC -32700 Parse error.
			client.sendRaw("{not-valid-json\n");
			for (let i = 0; i < 40 && !client.errors.length; i += 1) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.equal((client.errors[0]?.error as { code: number }).code, -32700);

			const tools = await client.request(3, "tools/list");
			const listedTools = (tools.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean } }> }).tools;
			assert.deepEqual(listedTools.map((t) => t.name), ["about_user", "bro_advisor"]);
			assert.deepEqual(Object.keys(listedTools[1]!.inputSchema.properties), ["question"]);
			assert.equal(listedTools[1]!.inputSchema.additionalProperties, false);

			const about = await client.request(4, "tools/call", { name: "about_user", arguments: { query: "concise" } });
			const aboutText = (about.result as { content: Array<{ text: string }> }).content[0]!.text;
			assert.match(aboutText, /Concise replies/);

			// Same-ID concurrent batch starting with about_user must reserve the request ID across both about_user+about_user and about_user+bro_advisor.
			const batchSameAbout = await client.requestBatch(
				{ id: 70, method: "tools/call", params: { name: "about_user", arguments: { query: "concise" } } },
				{ id: 70, method: "tools/call", params: { name: "about_user", arguments: { query: "concise" } } },
			);
			assert.equal(batchSameAbout.filter((r) => Boolean(r.result)).length, 1);
			assert.equal(batchSameAbout.filter((r) => (r.error as { code?: number } | undefined)?.code === -32600).length, 1);

			const batchAboutThenAdvisor = await client.requestBatch(
				{ id: 71, method: "tools/call", params: { name: "about_user", arguments: { query: "concise" } } },
				{ id: 71, method: "tools/call", params: { name: "bro_advisor", arguments: { question: "Dup" }, _meta: { "antigravity.google/conversation_id": convId } } },
			);
			assert.equal(batchAboutThenAdvisor.filter((r) => Boolean(r.result)).length, 1);
			assert.equal(batchAboutThenAdvisor.filter((r) => (r.error as { code?: number } | undefined)?.code === -32600).length, 1);

			// Missing _meta fails closed even if spoofed _bro_* args are passed.
			const missingBinding = await client.request(5, "tools/call", {
				name: "bro_advisor",
				arguments: { question: "Hello", _bro_conv: convId, _bro_transcript: transcriptPath, _bro_cwd: workspaceDir },
			});
			assert.equal((missingBinding.result as { isError: boolean }).isError, true);

			// Unknown conversationId with no hook record fails closed.
			const missingHookRecord = await client.request(6, "tools/call", {
				name: "bro_advisor",
				arguments: { question: "Hello" },
				_meta: { "antigravity.google/conversation_id": "conv-never-hooked" },
			});
			assert.equal((missingHookRecord.result as { isError: boolean }).isError, true);

			// Missing transcript file on disk fails closed (never consults on empty transcript).
			const convMissingFile = "conv-missing-file";
			runHook({ hookEventName: "SessionStart", conversationId: convMissingFile, transcriptPath: join(root, "absent.jsonl"), cwd: workspaceDir }, env);
			const missingTranscriptRes = await client.request(61, "tools/call", {
				name: "bro_advisor",
				arguments: { question: "Hello" },
				_meta: { "antigravity.google/conversation_id": convMissingFile },
			});
			assert.equal((missingTranscriptRes.result as { isError: boolean }).isError, true);

			// Spoofed _bro_transcript and _bro_cwd are ignored when valid _meta is provided; uses hook-recorded paths!
			const advice = await client.request(7, "tools/call", {
				name: "pi-bro/bro_advisor",
				arguments: {
					question: "Check locking",
					_bro_conv: "conv-other",
					_bro_transcript: evilTranscript,
					_bro_cwd: evilCwd,
				},
				_meta: {
					"antigravity.google/conversation_id": convId,
					progressToken: "tok-7",
				},
			});
			const adviceRes = advice.result as { isError?: boolean; content: Array<{ text: string }> };
			assert.notEqual(adviceRes.isError, true);
			assert.match(adviceRes.content[0]!.text, /Advisor reply: verified\./);
			assert.ok(client.notifications.some((n) => n.method === "notifications/progress"));

			const recordedAgy = JSON.parse(readFileSync(logFile, "utf8")) as {
				stdin: string;
				cwd: string;
				broInternalChild: string;
				leakedHostVars: string[];
				preservedCliVar: string | null;
			};
			assert.equal(recordedAgy.cwd, workspaceDir);
			assert.equal(recordedAgy.broInternalChild, "1");
			assert.deepEqual(recordedAgy.leakedHostVars, []);
			assert.equal(recordedAgy.preservedCliVar, "1");
			assert.match(recordedAgy.stdin, /Check concurrency edge cases\./);
			assert.match(recordedAgy.stdin, /Inspect worker queue/);
			assert.doesNotMatch(recordedAgy.stdin, /EVIL_CANARY_LEAK/);
			assert.doesNotMatch(recordedAgy.stdin, /call_mcp_tool/);
		} finally {
			await client.close();
		}

		// Cancellation & duplicate-id tests: bogus/missing requestId must NOT abort active request.
		const pidFile = join(workspaceDir, "sleep.pid");
		const cancelClient = new McpTestClient({ ...env, FAKE_AGY_MODE: "sleep", FAKE_AGY_PID_FILE: pidFile }, workspaceDir);
		try {
			await cancelClient.request(1, "initialize", { protocolVersion: "2025-06-18" });
			const pendingCall = cancelClient.request(99, "tools/call", {
				name: "bro_advisor",
				arguments: { question: "Slow check" },
				_meta: { "antigravity.google/conversation_id": convId },
			});

			const startWait = Date.now();
			while (!existsSync(pidFile) && Date.now() - startWait < 5_000) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.ok(existsSync(pidFile), "fake agy child should start");
			const childPid = Number(readFileSync(pidFile, "utf8").trim());

			// Duplicate in-flight ID returns -32600 for both about_user and bro_advisor without overwriting active AbortController.
			// Note: McpTestClient dispatches matching id waiters FIFO, so the first -32600 resolves pendingCall.
			const dupAboutCall = cancelClient.request(99, "tools/call", {
				name: "about_user",
				arguments: {},
			});
			const dupAboutResponse = await pendingCall;
			assert.equal((dupAboutResponse.error as { code: number }).code, -32600);

			const dupCall = cancelClient.request(99, "tools/call", {
				name: "bro_advisor",
				arguments: { question: "Dup" },
				_meta: { "antigravity.google/conversation_id": convId },
			});
			const dupResponse = await dupAboutCall;
			assert.equal((dupResponse.error as { code: number }).code, -32600);

			// Invalid / missing requestId cancellation must NOT cancel #99.
			cancelClient.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: {} });
			cancelClient.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });
			await new Promise((r) => setTimeout(r, 100));
			let stillAlive = false;
			try {
				process.kill(childPid, 0);
				stillAlive = true;
			} catch {}
			assert.equal(stillAlive, true, "cancellation without matching requestId must not abort active call");

			// Valid cancellation aborts #99 and kills child.
			cancelClient.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 99, reason: "user" } });
			const cancelResponse = await dupCall;
			assert.equal((cancelResponse.error as { code: number }).code, -32800);

			let alive = true;
			for (let i = 0; i < 40; i += 1) {
				try {
					process.kill(childPid, 0);
					await new Promise((r) => setTimeout(r, 50));
				} catch {
					alive = false;
					break;
				}
			}
			assert.equal(alive, false, "spawned child process must terminate on notifications/cancelled");

			// Immediate stdin.end() after piped about_user must STILL return its reply rather than dropping it on half-close.
			const pipedAbout = cancelClient.request(100, "tools/call", { name: "about_user", arguments: { query: "concise" } });
			cancelClient.child.stdin.end();
			const pipedAboutRes = await pipedAbout;
			assert.match(((pipedAboutRes.result as { content: Array<{ text: string }> }).content[0]!).text, /Concise replies/);
		} finally {
			await cancelClient.close();
		}

		// Host crash (closing stdin while bro_advisor child is sleeping) must still abort and kill child process.
		const crashPidFile = join(workspaceDir, "sleep-crash.pid");
		const crashClient = new McpTestClient({ ...env, FAKE_AGY_MODE: "sleep", FAKE_AGY_PID_FILE: crashPidFile }, workspaceDir);
		try {
			await crashClient.request(1, "initialize", { protocolVersion: "2025-06-18" });
			crashClient.send({
				jsonrpc: "2.0",
				id: 101,
				method: "tools/call",
				params: {
					name: "bro_advisor",
					arguments: { question: "Hang" },
					_meta: { "antigravity.google/conversation_id": convId },
				},
			});
			const startCrashWait = Date.now();
			while (!existsSync(crashPidFile) && Date.now() - startCrashWait < 5_000) {
				await new Promise((r) => setTimeout(r, 25));
			}
			assert.ok(existsSync(crashPidFile), "fake agy child should start before stdin close");
			const crashPid = Number(readFileSync(crashPidFile, "utf8").trim());
			await crashClient.close();
			let crashAlive = true;
			for (let i = 0; i < 40; i += 1) {
				try {
					process.kill(crashPid, 0);
					await new Promise((r) => setTimeout(r, 50));
				} catch {
					crashAlive = false;
					break;
				}
			}
			assert.equal(crashAlive, false, "spawned advisor child must terminate when host stdin closes");
		} finally {
			await crashClient.close();
		}
	});
});

test("built agy-bro cli.js supports install/uninstall safety, sessions, doctor --plain, mode, and non-TTY fail-fast", async () => {
	await withTempWorkspace(async ({ root, agyConfigDir, agyBinDir, sharedDir, stateDir, workspaceDir, fakeBinDir, env }) => {
		createFakeAgyBinary(fakeBinDir);
		const runCliProc = (args: string[]) =>
			spawnSync(process.execPath, [cliEntry, ...args], { cwd: workspaceDir, env, encoding: "utf8", timeout: 15_000 });

		const ver = runCliProc(["--version"]);
		assert.equal(ver.status, 0, ver.stderr);
		assert.match(ver.stdout, /agy-bro 0\./);

		const help = runCliProc(["--help"]);
		assert.equal(help.status, 0, help.stderr);
		assert.match(help.stdout, /uninstall \[--link-bin\] \[--force\]/);
		for (const cmd of ["simplify", "show", "elevate", "remember-me", "overthink", "config", "doctor", "install"]) {
			assert.ok(help.stdout.includes(cmd), `help lists ${cmd}`);
		}

		// Before install: doctor --plain MUST fail honestly and omit Pi commands / Guided review.
		const preDoctor = runCliProc(["doctor", "--plain"]);
		assert.equal(preDoctor.status, 0, preDoctor.stderr);
		assert.match(preDoctor.stdout, /✗ \*\*Antigravity plugin:\*\*/);
		assert.match(preDoctor.stdout, /✗ \*\*Advisor tool:\*\*/);
		assert.match(preDoctor.stdout, /\*\*Bro needs attention\.\*\*/);
		assert.match(preDoctor.stdout, /agy-bro doctor --plain/);
		assert.doesNotMatch(preDoctor.stdout, /Guided review/);
		assert.doesNotMatch(preDoctor.stdout, /press \*\*R\*\*/);
		assert.doesNotMatch(preDoctor.stdout, /\/bro (?:config|doctor)/);

		// Non-TTY interactive commands must fail fast instead of emitting raw escape sequences or hanging.
		for (const cmd of ["simplify", "config", "elevate", "overthink", "advisor-steer"]) {
			const nonTty = runCliProc([cmd]);
			assert.equal(nonTty.status, 1, `${cmd} should fail cleanly without a TTY`);
			assert.match(nonTty.stderr, /requires an interactive terminal \(TTY\)/);
			assert.equal(nonTty.stdout.includes("\x1b[?1049h"), false);
		}

		// Install preflight: collision on bin link must not leave plugin installed either.
		mkdirSync(agyBinDir, { recursive: true });
		const binTarget = join(agyBinDir, "agy-bro");
		writeFileSync(binTarget, "#!/bin/sh\necho foreign\n");
		const blockedInstall = runCliProc(["install", "--copy", "--link-bin"]);
		assert.equal(blockedInstall.status, 1);
		assert.match(blockedInstall.stderr, /Binary link already exists/);
		assert.equal(existsSync(join(agyConfigDir, "plugins", "pi-bro")), false);
		rmSync(binTarget);

		const installRes = runCliProc(["install", "--copy", "--link-bin"]);
		assert.equal(installRes.status, 0, installRes.stderr);
		const installedPlugin = join(agyConfigDir, "plugins", "pi-bro");
		assert.equal(lstatSync(installedPlugin).isDirectory(), true);
		assert.equal(existsSync(join(installedPlugin, "dist", "hook.js")), true);
		assert.equal(existsSync(join(installedPlugin, "dist", "mcp.js")), true);
		assert.equal(lstatSync(binTarget).isSymbolicLink(), true);

		// Hook tracks session, CLI `sessions` lists it.
		const transcriptPath = join(workspaceDir, "transcript_full.jsonl");
		runHook({ hookEventName: "SessionStart", conversationId: "conv-cli-1", transcriptPath, cwd: workspaceDir }, env);
		const sessionsRes = runCliProc(["sessions"]);
		assert.equal(sessionsRes.status, 0, sessionsRes.stderr);
		assert.match(sessionsRes.stdout, /conv-cli-1/);

		const modeRes = runCliProc(["mode", "faithful"]);
		assert.equal(modeRes.status, 0, modeRes.stderr);
		assert.match(modeRes.stdout, /Bro mode: faithful/);
		assert.equal(JSON.parse(readFileSync(join(stateDir, "bro-settings.json"), "utf8")).mode, "faithful");
		assert.equal(existsSync(join(sharedDir, "bro-settings.json")), false);

		// Standalone doctor --plain must fail Advisor compatibility when hand-edited settings force backend "pi".
		const savedSettings = readFileSync(join(stateDir, "bro-settings.json"), "utf8");
		const parsedSettings = JSON.parse(savedSettings) as Record<string, unknown>;
		writeFileSync(
			join(stateDir, "bro-settings.json"),
			JSON.stringify({
				...parsedSettings,
				overrides: { advisor: { backend: "pi", model: "openai/gpt-5", effort: "low" } },
			}),
		);
		const piAdvisorDoctor = runCliProc(["doctor", "--plain"]);
		assert.equal(piAdvisorDoctor.status, 0, piAdvisorDoctor.stderr);
		assert.match(piAdvisorDoctor.stdout, /✗ \*\*Advisor compatibility:\*\* Pi backend is unavailable/);
		assert.match(piAdvisorDoctor.stdout, /\*\*Bro needs attention\.\*\*/);
		writeFileSync(join(stateDir, "bro-settings.json"), savedSettings);

		const doctorRes = runCliProc(["doctor", "--plain"]);
		assert.equal(doctorRes.status, 0, doctorRes.stderr);
		assert.match(doctorRes.stdout, /# Bro doctor/);
		assert.match(doctorRes.stdout, /✓ \*\*Antigravity plugin:\*\*/);
		assert.match(doctorRes.stdout, /✓ \*\*Shared memories:\*\*/);
		assert.match(doctorRes.stdout, /\*\*Bro is ready\.\*\*/);

		// Missing hooks.json or mcp_config.json must fail both Antigravity plugin and Advisor tool doctor checks.
		for (const manifestFile of ["mcp_config.json", "hooks.json"] as const) {
			const manifestPath = join(installedPlugin, manifestFile);
			const savedManifest = readFileSync(manifestPath, "utf8");
			rmSync(manifestPath);
			try {
				const incompleteDoctor = runCliProc(["doctor", "--plain"]);
				assert.equal(incompleteDoctor.status, 0, incompleteDoctor.stderr);
				assert.match(
					incompleteDoctor.stdout,
					new RegExp(`✗ \\*\\*Antigravity plugin:\\*\\* .*missing: .*${manifestFile}`),
				);
				assert.match(
					incompleteDoctor.stdout,
					new RegExp(`✗ \\*\\*Advisor tool:\\*\\* incomplete plugin .*missing: .*${manifestFile}`),
				);
				assert.match(incompleteDoctor.stdout, /\*\*Bro needs attention\.\*\*/);
			} finally {
				writeFileSync(manifestPath, savedManifest);
			}
		}

		// Preflight uninstall checks both targets before deleting either, and verifies package ownership of CLI symlinks.
		const foreignPkgBinDir = join(root, "foreign-pkg", "dist", "antigravity");
		mkdirSync(foreignPkgBinDir, { recursive: true });
		const foreignCli = join(foreignPkgBinDir, "cli.js");
		writeFileSync(foreignCli, "#!/usr/bin/env node\n");
		rmSync(binTarget);
		symlinkSync(foreignCli, binTarget);
		const refuseForeignBinSymlink = runCliProc(["uninstall", "--link-bin"]);
		assert.equal(refuseForeignBinSymlink.status, 1);
		assert.match(refuseForeignBinSymlink.stderr, /does not look like a pi-bro CLI symlink/);
		assert.equal(existsSync(installedPlugin), true, "plugin install must remain intact when bin preflight fails");

		// Uninstall preflight rejects a directory at the bin target even under --force, leaving the plugin intact.
		const tmpDirBin = join(root, "tmp-dir-bin");
		rmSync(binTarget);
		mkdirSync(binTarget, { recursive: true });
		writeFileSync(join(binTarget, "important.txt"), "keep-bin-dir");
		// install --force --link-bin MUST also refuse a directory at binTarget without deleting either target.
		const refuseForceInstallDir = runCliProc(["install", "--copy", "--link-bin", "--force"]);
		assert.equal(refuseForceInstallDir.status, 1);
		assert.match(refuseForceInstallDir.stderr, /is a directory; refusing to replace it/);
		assert.equal(readFileSync(join(binTarget, "important.txt"), "utf8"), "keep-bin-dir");
		assert.equal(existsSync(installedPlugin), true);

		const refuseDirBin = runCliProc(["uninstall", "--link-bin", "--force"]);
		assert.equal(refuseDirBin.status, 1);
		assert.match(refuseDirBin.stderr, /is a directory; refusing to remove it/);
		assert.equal(existsSync(installedPlugin), true, "plugin must remain when bin preflight fails under --force");
		renameSync(binTarget, tmpDirBin);
		rmSync(tmpDirBin, { recursive: true, force: true });
		symlinkSync(cliEntry, binTarget);

		// Uninstall refuses to delete an unrelated regular binary without --force, even if plugin dir is missing.
		rmSync(installedPlugin, { recursive: true, force: true });
		rmSync(binTarget);
		writeFileSync(binTarget, "#!/bin/sh\necho keep-me\n");
		const refuseForeign = runCliProc(["uninstall", "--link-bin"]);
		assert.equal(refuseForeign.status, 1);
		assert.match(refuseForeign.stderr, /does not look like a pi-bro CLI symlink/);
		assert.equal(existsSync(binTarget), true);

		// Restore Bro symlink and uninstall cleanly even though plugin dir was already absent.
		rmSync(binTarget);
		symlinkSync(cliEntry, binTarget);
		const uninstallRes = runCliProc(["uninstall", "--link-bin"]);
		assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
		assert.equal(existsSync(installedPlugin), false);
		assert.equal(existsSync(binTarget), false);

		// Install rollback restores backup even when promotion fails immediately after moving existing target to .bak.
		const rollbackRoot = join(root, "rollback-test");
		mkdirSync(rollbackRoot, { recursive: true });
		const targetPlugin = join(rollbackRoot, "plugin");
		const stagingPlugin = join(rollbackRoot, "plugin.staging");
		const targetBin = join(rollbackRoot, "bin-agy-bro");
		const stagingBin = join(rollbackRoot, "bin-agy-bro.staging");
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		let failedPluginPromote = false;
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					mkdir: (async (p: Parameters<typeof mkdir>[0], opts?: Parameters<typeof mkdir>[1]) => {
						if (!failedPluginPromote && p === targetPlugin) {
							failedPluginPromote = true;
							throw new Error("injected plugin promotion failure");
						}
						return mkdir(p, opts);
					}) as typeof mkdir,
					rm,
				}),
			/injected plugin promotion failure/,
		);
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");
		assert.equal(existsSync(stagingPlugin), false);

		// If bin promotion fails immediately after backing up the old bin link, BOTH targets must roll back cleanly.
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		writeFileSync(targetBin, "old-bin");
		writeFileSync(stagingBin, "new-bin");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					linkedBinPath: targetBin,
					binStaging: stagingBin,
					hasExistingBin: true,
					rename: async (from, to) => {
						if (from === stagingBin) throw new Error("injected bin promotion failure");
						return rename(from, to);
					},
					rm,
				}),
			/injected bin promotion failure/,
		);
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");
		assert.equal(readFileSync(targetBin, "utf8"), "old-bin");
		assert.equal(existsSync(stagingPlugin), false);
		assert.equal(existsSync(stagingBin), false);

		// Non-force post-preflight bin appearance must fail closed with EEXIST and roll back plugin changes.
		rmSync(targetBin, { force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		writeFileSync(targetBin, "keep-user-bin");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					linkedBinPath: targetBin,
					cliTarget: cliEntry,
					hasExistingBin: false,
					rename,
					rm,
					lstat,
					symlink,
				}),
			/already exists/i,
		);
		assert.equal(readFileSync(targetBin, "utf8"), "keep-user-bin");
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");
		assert.equal(existsSync(stagingPlugin), false);

		// Force install refuses and preserves a directory swapped into targetBin either before pre-check or mid-backup.
		rmSync(targetBin, { force: true });
		mkdirSync(targetBin, { recursive: true });
		writeFileSync(join(targetBin, "keep.txt"), "keep-dir-entry");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		writeFileSync(stagingBin, "new-bin");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					linkedBinPath: targetBin,
					binStaging: stagingBin,
					hasExistingBin: true,
					rename,
					rm,
					lstat,
				}),
			/is a directory/,
		);
		assert.equal(readFileSync(join(targetBin, "keep.txt"), "utf8"), "keep-dir-entry");
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");

		rmSync(targetBin, { recursive: true, force: true });
		writeFileSync(targetBin, "old-bin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		writeFileSync(stagingBin, "new-bin");
		let swappedToDir = false;
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					linkedBinPath: targetBin,
					binStaging: stagingBin,
					hasExistingBin: true,
					lstat,
					rm,
					rename: async (from, to) => {
						if (!swappedToDir && from === targetBin) {
							swappedToDir = true;
							rmSync(targetBin, { force: true });
							mkdirSync(targetBin, { recursive: true });
							writeFileSync(join(targetBin, "keep.txt"), "keep-nanosec-dir");
						}
						return rename(from, to);
					},
				}),
			/is a directory/,
		);
		assert.equal(readFileSync(join(targetBin, "keep.txt"), "utf8"), "keep-nanosec-dir");
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");
		assert.equal(readdirSync(rollbackRoot).some((name) => name.includes(".bak")), false);

		// Fresh copy refuses and preserves a pre-existing empty directory at target.
		rmSync(targetPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					mkdir,
					rename,
					rm,
					lstat,
				}),
			/Plugin already exists/,
		);
		assert.equal(lstatSync(targetPlugin).isDirectory(), true);
		assert.deepEqual(readdirSync(targetPlugin), []);
		assert.equal(existsSync(stagingPlugin), false);

		// Bin-first commit prevents plugin mutations if bin linking fails; EEXIST on plugin still rolls back newly linked bin.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(targetBin, { recursive: true, force: true });
		const symlinkSrcDir = join(rollbackRoot, "plugin-src");
		mkdirSync(symlinkSrcDir, { recursive: true });
		writeFileSync(join(symlinkSrcDir, "marker.txt"), "src-plugin");
		const winnerDir = join(rollbackRoot, "winner-dir");
		mkdirSync(winnerDir, { recursive: true });
		writeFileSync(join(winnerDir, "winner.txt"), "concurrent-install-winner");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginSymlinkTarget: symlinkSrcDir,
					hasExistingPlugin: false,
					linkedBinPath: targetBin,
					cliTarget: cliEntry,
					hasExistingBin: false,
					lstat,
					rm,
					symlink: async (from, to, type) => {
						if (to === targetPlugin) {
							renameSync(winnerDir, targetPlugin);
							const err = Object.assign(new Error("EEXIST"), { code: "EEXIST" });
							throw err;
						}
						return symlink(from, to, type);
					},
				}),
			/Plugin already exists/,
		);
		assert.equal(existsSync(targetBin), false, "newly linked bin must roll back when plugin promotion fails");
		assert.equal(readFileSync(join(targetPlugin, "winner.txt"), "utf8"), "concurrent-install-winner");

		// Valid and dangling bin backup symlinks restore as symlinks (not dereferenced regular copies) via real restoreNonClobbering.
		for (const [label, linkDest] of [
			["valid-bin-symlink", cliEntry],
			["dangling-bin-symlink", join(rollbackRoot, "missing-cli-entry.js")],
		] as const) {
			rmSync(targetPlugin, { recursive: true, force: true });
			mkdirSync(targetPlugin, { recursive: true });
			writeFileSync(join(targetPlugin, "marker.txt"), `old-${label}`);
			mkdirSync(stagingPlugin, { recursive: true });
			writeFileSync(join(stagingPlugin, "marker.txt"), `new-${label}`);
			rmSync(targetBin, { recursive: true, force: true });
			symlinkSync(linkDest, targetBin);
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						linkedBinPath: targetBin,
						cliTarget: join(root, "new-cli-entry.js"),
						hasExistingBin: true,
						lstat: async (p) => {
							const st = await lstat(p);
							if (p === stagingPlugin) throw new Error("injected post-bin failure");
							return st;
						},
					}),
				/injected post-bin failure/,
			);
			assert.equal(lstatSync(targetBin).isSymbolicLink(), true, `${label} must restore as symlink`);
			assert.equal(readlinkSync(targetBin), linkDest);
			assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), `old-${label}`);
			assert.equal(readdirSync(rollbackRoot).some((name) => name.includes(".bak")), false);
		}

		// Forced plugin staging inspection failure aborts BEFORE backing up/moving targetPlugin and rolls back bin.
		rmSync(targetPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-plugin");
		rmSync(stagingPlugin, { recursive: true, force: true });
		rmSync(targetBin, { force: true });
		writeFileSync(targetBin, "old-bin");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					linkedBinPath: targetBin,
					cliTarget: cliEntry,
					hasExistingBin: true,
				}),
			/ENOENT/,
		);
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");
		assert.equal(readFileSync(targetBin, "utf8"), "old-bin");
		assert.equal(readdirSync(rollbackRoot).some((name) => name.includes(".bak")), false);

		// Forced bin with cliTarget fails with EEXIST if another file appears immediately after backup rename.
		rmSync(targetPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-plugin");
		rmSync(targetBin, { recursive: true, force: true });
		writeFileSync(targetBin, "old-bin");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					linkedBinPath: targetBin,
					cliTarget: cliEntry,
					hasExistingBin: true,
					lstat,
					symlink,
					rm,
					rename: async (from, to) => {
						const out = await rename(from, to);
						if (from === targetBin) {
							writeFileSync(targetBin, "intruder-bin");
						}
						return out;
					},
				}),
			/Binary link already exists/,
		);
		assert.equal(readFileSync(targetBin, "utf8"), "intruder-bin");
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-plugin");
		const intruderBaks = readdirSync(rollbackRoot).filter((name) => name.startsWith(".agy-bro-") && name.endsWith(".bak"));
		assert.equal(intruderBaks.length, 1);
		assert.equal(readFileSync(join(rollbackRoot, intruderBaks[0]!), "utf8"), "old-bin");
		rmSync(join(rollbackRoot, intruderBaks[0]!), { force: true });

		// Fresh uninstall on absent destinations must not create plugin/bin parent directories or leave lock files.
		const freshRoot = join(root, "fresh-uninstall");
		const freshPluginParent = join(freshRoot, "agy-config", "plugins");
		const freshBinParent = join(freshRoot, "agy-bin");
		const freshUninstall = spawnSync(process.execPath, [cliEntry, "uninstall", "--link-bin"], {
			cwd: workspaceDir,
			env: {
				...env,
				HOME: freshRoot,
				AGY_CONFIG_DIR: join(freshRoot, "agy-config"),
				AGY_BIN_DIR: freshBinParent,
			},
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(freshUninstall.status, 0, freshUninstall.stderr);
		assert.equal(existsSync(freshPluginParent), false);
		assert.equal(existsSync(freshBinParent), false);
		const freshLockDir = join(freshRoot, ".pi", ".bro-install-locks");
		assert.equal(existsSync(freshLockDir) ? readdirSync(freshLockDir).length : 0, 0);

		// Fresh copy must abort before moving staged entries and preserve an injected non-empty directory.
		rmSync(targetPlugin, { recursive: true, force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "plugin.json"), JSON.stringify({ name: "pi-bro" }));
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					mkdir: async (dir) => {
						await mkdir(dir);
						writeFileSync(join(dir as string, "plugin.json"), "preexisting");
					},
					readdir: async (dir) => readdirSync(dir),
					rename,
					rm,
					lstat,
				}),
			/Plugin already exists/,
		);
		assert.equal(readFileSync(join(targetPlugin, "plugin.json"), "utf8"), "preexisting");

		// Install locks canonicalize only ancestors, keeping the same lock key before/after installing leaf symlinks.
		const realConfigParent = join(root, "canon-real");
		const symConfigParent = join(root, "canon-sym");
		mkdirSync(realConfigParent, { recursive: true });
		symlinkSync(realConfigParent, symConfigParent);
		const targetSource = join(root, "source-plugin-dir");
		mkdirSync(targetSource, { recursive: true });
		const targetLeaf = join(realConfigParent, "missing-leaf", "pi-bro");
		const symLeaf = join(symConfigParent, "missing-leaf", "pi-bro");
		await withProcessEnv({ ...env, PI_BRO_AGY_DIR: join(root, "state-a") }, workspaceDir, async () => {
			const lockBefore = await installLockPaths(targetLeaf);
			await withProcessEnv({ ...env, PI_BRO_AGY_DIR: join(root, "state-b") }, workspaceDir, async () => {
				const lockViaSymParent = await installLockPaths(symLeaf);
				assert.deepEqual(lockBefore, lockViaSymParent);

				mkdirSync(join(realConfigParent, "missing-leaf"), { recursive: true });
				symlinkSync(targetSource, targetLeaf);
				const lockAfterInstalledSymlink = await installLockPaths(targetLeaf);
				assert.deepEqual(lockAfterInstalledSymlink, lockBefore);
			});
		});

		// Fresh copy with nested subdirectory and EXDEV succeeds via staged temp file + link with zero leftover temps.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(join(stagingPlugin, "dist"), { recursive: true });
		writeFileSync(join(stagingPlugin, "plugin.json"), JSON.stringify({ name: "pi-bro" }));
		writeFileSync(join(stagingPlugin, "dist", "hook.js"), "console.log('ok');\n");
		await commitStagedInstall({
			target: targetPlugin,
			pluginStaging: stagingPlugin,
			hasExistingPlugin: false,
			link: async (srcFile, destFile) => {
				if ((srcFile as string).startsWith(stagingPlugin)) {
					const err = Object.assign(new Error("EXDEV"), { code: "EXDEV" });
					throw err;
				}
				return link(srcFile, destFile);
			},
		});
		assert.equal(readFileSync(join(targetPlugin, "dist", "hook.js"), "utf8"), "console.log('ok');\n");
		assert.equal(readdirSync(join(targetPlugin, "dist")).some((n) => n.endsWith(".tmp")), false);
		assert.equal(existsSync(stagingPlugin), false);

		// EXDEV failure on empty target cleans temp file and removes empty dirs so retries succeed.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(join(stagingPlugin, "dist"), { recursive: true });
		writeFileSync(join(stagingPlugin, "dist", "hook.js"), "console.log('ok');\n");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					link: async (srcFile, destFile) => {
						if ((srcFile as string).startsWith(stagingPlugin)) {
							rmSync(srcFile as string, { force: true });
							const err = Object.assign(new Error("EXDEV"), { code: "EXDEV" });
							throw err;
						}
						return link(srcFile, destFile);
					},
				}),
			/ENOENT/,
		);
		assert.equal(existsSync(targetPlugin), false, "empty target dir should be rmdir'd so retry succeeds");

		// Fresh copy mid-copy collision rolls back linked bin while never deleting already-published files.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "hooks.json"), "{}");
		writeFileSync(join(stagingPlugin, "plugin.json"), JSON.stringify({ name: "pi-bro" }));
		rmSync(targetBin, { recursive: true, force: true });
		let injectedConcurrentFile = false;
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					linkedBinPath: targetBin,
					cliTarget: cliEntry,
					hasExistingBin: false,
					mkdir,
					readdir: async (dir) => readdirSync(dir).sort(),
					lstat,
					rm,
					link: async (srcFile, destFile) => {
						if (!injectedConcurrentFile && (destFile as string).endsWith("hooks.json")) {
							injectedConcurrentFile = true;
							await link(srcFile, destFile);
							writeFileSync(join(targetPlugin, "plugin.json"), "other-writer-file");
							return;
						}
						return link(srcFile, destFile);
					},
				}),
			/Plugin already exists/,
		);
		assert.equal(existsSync(targetBin), false, "linked bin rolls back when copyExclusive aborts");
		assert.equal(readFileSync(join(targetPlugin, "hooks.json"), "utf8"), "{}");
		assert.equal(readFileSync(join(targetPlugin, "plugin.json"), "utf8"), "other-writer-file");

		// Fresh copy EXDEV collision leaves existing target file untouched without partial write.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "plugin.json"), "staged-content");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					mkdir,
					readdir: async (dir) => readdirSync(dir),
					lstat,
					rm,
					link: async (_src, destFile) => {
						writeFileSync(destFile, "concurrent-collision");
						const err = Object.assign(new Error("EXDEV"), { code: "EXDEV" });
						throw err;
					},
				}),
			/Plugin already exists/,
		);
		assert.equal(readFileSync(join(targetPlugin, "plugin.json"), "utf8"), "concurrent-collision");

		// Forced symlink install uses EEXIST-atomic symlink (not replacing rename) and preserves intruder + .bak on conflict.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(targetBin, { recursive: true, force: true });
		const origPluginSrc = join(root, "orig-plugin-src");
		const nextPluginSrc = join(root, "next-plugin-src");
		mkdirSync(origPluginSrc, { recursive: true });
		mkdirSync(nextPluginSrc, { recursive: true });
		symlinkSync(origPluginSrc, targetPlugin, process.platform === "win32" ? "junction" : "dir");
		let injectPluginIntruder = true;
		let stderrOutput = "";
		const origStderrWrite = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			stderrOutput += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginSymlinkTarget: nextPluginSrc,
						hasExistingPlugin: true,
						symlink: async (linkTarget, linkPath, type) => {
							if (injectPluginIntruder && linkPath === targetPlugin) {
								injectPluginIntruder = false;
								writeFileSync(targetPlugin, "concurrent-plugin-intruder");
							}
							return symlink(linkTarget, linkPath, type);
						},
					}),
				/Plugin already exists/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.equal(readFileSync(targetPlugin, "utf8"), "concurrent-plugin-intruder");
		assert.match(stderrOutput, /Preserved backup .* because restoring .* failed/);
		const pluginBaks = readdirSync(dirname(targetPlugin)).filter((n) => n.startsWith(".pi-bro-") && n.endsWith(".bak"));
		assert.equal(pluginBaks.length, 1);
		assert.equal(readlinkSync(join(dirname(targetPlugin), pluginBaks[0]!)), origPluginSrc);
		rmSync(join(dirname(targetPlugin), pluginBaks[0]!), { recursive: true, force: true });

		// Forced symlink install cleanly restores original symlink via symlinkOp when target slot remains free.
		rmSync(targetPlugin, { recursive: true, force: true });
		symlinkSync(origPluginSrc, targetPlugin, process.platform === "win32" ? "junction" : "dir");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginSymlinkTarget: nextPluginSrc,
					hasExistingPlugin: true,
					symlink: async (linkTarget, linkPath, type) => {
						if (linkPath === targetPlugin && linkTarget === nextPluginSrc) {
							throw Object.assign(new Error("EACCES"), { code: "EACCES" });
						}
						return symlink(linkTarget, linkPath, type);
					},
				}),
			/EACCES/,
		);
		assert.equal(lstatSync(targetPlugin).isSymbolicLink(), true);
		assert.equal(readlinkSync(targetPlugin), origPluginSrc);
		assert.equal(readdirSync(dirname(targetPlugin)).some((n) => n.endsWith(".bak")), false);

		// Symlink binBackup restoration uses symlinkOp (never clobbers concurrent bin entry) and preserves .bak on EEXIST.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(targetBin, { recursive: true, force: true });
		const origBinSrc = join(root, "orig-cli.js");
		writeFileSync(origBinSrc, "#!/usr/bin/env node\n");
		symlinkSync(origBinSrc, targetBin);
		let binStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			binStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginSymlinkTarget: nextPluginSrc,
						hasExistingPlugin: false,
						linkedBinPath: targetBin,
						cliTarget: cliEntry,
						hasExistingBin: true,
						symlink: async (linkTarget, linkPath, type) => {
							if (linkPath === targetPlugin) {
								throw Object.assign(new Error("EACCES"), { code: "EACCES" });
							}
							return symlink(linkTarget, linkPath, type);
						},
						rm: async (rmPath, opts) => {
							await rm(rmPath, opts);
							if (rmPath === targetBin) {
								writeFileSync(targetBin, "concurrent-bin-intruder");
							}
						},
					}),
				/EACCES/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.equal(readFileSync(targetBin, "utf8"), "concurrent-bin-intruder");
		assert.match(binStderr, /Preserved backup .* because restoring .* failed/);
		const binBaks = readdirSync(dirname(targetBin)).filter((n) => n.startsWith(".agy-bro-") && n.endsWith(".bak"));
		assert.equal(binBaks.length, 1);
		assert.equal(readlinkSync(join(dirname(targetBin), binBaks[0]!)), origBinSrc);
		rmSync(join(dirname(targetBin), binBaks[0]!), { recursive: true, force: true });
		rmSync(targetBin, { recursive: true, force: true });

		// EPERM fallback leaves incomplete public destEntry in place on write failure instead of unlinking public pathnames.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "hooks.json"), "{\"ok\":true}\n");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					link: async () => {
						throw Object.assign(new Error("EPERM"), { code: "EPERM" });
					},
					open: async (filePath, flags, mode) => {
						const handle = await open(filePath, flags, mode);
						if ((filePath as string) === join(targetPlugin, "hooks.json")) {
							return Object.assign(handle, {
								writeFile: async () => {
									throw Object.assign(new Error("disk write failed"), { code: "EIO" });
								},
							});
						}
						return handle;
					},
				}),
			/Incomplete file written at .*hooks\.json while installing plugin \(copy left in place\)/,
		);
		assert.equal(existsSync(join(targetPlugin, "hooks.json")), true);
		assert.equal(readdirSync(targetPlugin).some((n) => n.endsWith(".tmp")), false);

		// Forced --copy promotion and directory restore both use atomic mkdir (never overwriting a concurrent empty dir) and preserve .bak.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-dir-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-dir-plugin");
		const concurrentEmptyDirRenames: Array<[string, string]> = [];
		let emptyDirStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			emptyDirStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						rename: async (from, to) => {
							concurrentEmptyDirRenames.push([from as string, to as string]);
							const out = await rename(from, to);
							if (from === targetPlugin) {
								mkdirSync(targetPlugin);
							}
							return out;
						},
					}),
				/Plugin already exists/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.equal(concurrentEmptyDirRenames.some(([from, to]) => from.endsWith(".bak") && to === targetPlugin), false);
		assert.equal(lstatSync(targetPlugin).isDirectory(), true);
		assert.deepEqual(readdirSync(targetPlugin), []);
		assert.match(emptyDirStderr, /Preserved backup .* because restoring .* failed: Refusing to overwrite concurrent entry/);
		const emptyDirBaks = readdirSync(dirname(targetPlugin)).filter((n) => n.startsWith(".pi-bro-") && n.endsWith(".bak"));
		assert.equal(emptyDirBaks.length, 1);
		assert.equal(readFileSync(join(dirname(targetPlugin), emptyDirBaks[0]!, "marker.txt"), "utf8"), "old-dir-plugin");
		rmSync(join(dirname(targetPlugin), emptyDirBaks[0]!), { recursive: true, force: true });
		rmSync(targetPlugin, { recursive: true, force: true });

		// Forced --copy mid-copy EIO on file #2 unwinds our own published file #1 and restores the previous working plugin.
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-working-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "a-first.json"), "{}");
		writeFileSync(join(stagingPlugin, "b-second.json"), "{}");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: true,
					readdir: (async (dir: Parameters<typeof readdir>[0], opts?: Parameters<typeof readdir>[1]) =>
						(await readdir(dir, opts as undefined)).sort()) as typeof readdir,
					link: async (srcFile, destFile) => {
						if ((destFile as string).endsWith("b-second.json")) {
							throw Object.assign(new Error("EIO"), { code: "EIO" });
						}
						return link(srcFile, destFile);
					},
				}),
			/EIO/,
		);
		assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-working-plugin");
		assert.equal(existsSync(join(targetPlugin, "a-first.json")), false);
		assert.equal(readdirSync(dirname(targetPlugin)).some((n) => n.endsWith(".bak")), false);
		rmSync(targetPlugin, { recursive: true, force: true });

		// Forced --copy mid-copy failure with a concurrent foreign file removes only our own file #1, leaving foreign file + .bak intact.
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-working-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "a-first.json"), "{}");
		writeFileSync(join(stagingPlugin, "b-second.json"), "{}");
		let midConcurrentStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			midConcurrentStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						readdir: (async (dir: Parameters<typeof readdir>[0], opts?: Parameters<typeof readdir>[1]) =>
							(await readdir(dir, opts as undefined)).sort()) as typeof readdir,
						link: async (srcFile, destFile) => {
							if ((destFile as string).endsWith("b-second.json")) {
								writeFileSync(join(targetPlugin, "concurrent.txt"), "keep-me");
								throw Object.assign(new Error("EIO"), { code: "EIO" });
							}
							return link(srcFile, destFile);
						},
					}),
				/EIO/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.equal(existsSync(join(targetPlugin, "a-first.json")), false);
		assert.equal(readFileSync(join(targetPlugin, "concurrent.txt"), "utf8"), "keep-me");
		assert.match(midConcurrentStderr, /Preserved backup .* because restoring .* failed/);
		const midConcurrentBaks = readdirSync(dirname(targetPlugin)).filter((n) => n.startsWith(".pi-bro-") && n.endsWith(".bak"));
		assert.equal(midConcurrentBaks.length, 1);
		assert.equal(readFileSync(join(dirname(targetPlugin), midConcurrentBaks[0]!, "marker.txt"), "utf8"), "old-working-plugin");
		rmSync(join(dirname(targetPlugin), midConcurrentBaks[0]!), { recursive: true, force: true });
		rmSync(targetPlugin, { recursive: true, force: true });

		// Forced --copy EPERM direct-write fallback unwinds partial destEntry on writeFile or close() EIO and restores previous plugin.
		for (const failMode of ["writeFile", "close"] as const) {
			rmSync(targetPlugin, { recursive: true, force: true });
			rmSync(stagingPlugin, { recursive: true, force: true });
			mkdirSync(targetPlugin, { recursive: true });
			writeFileSync(join(targetPlugin, "marker.txt"), "old-working-plugin");
			mkdirSync(stagingPlugin, { recursive: true });
			writeFileSync(join(stagingPlugin, "hooks.json"), "{\"ok\":true}\n");
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						link: async () => {
							throw Object.assign(new Error("EPERM"), { code: "EPERM" });
						},
						open: async (filePath, flags, mode) => {
							const handle = await open(filePath, flags, mode);
							if ((filePath as string) === join(targetPlugin, "hooks.json")) {
								if (failMode === "writeFile") {
									return Object.assign(handle, {
										writeFile: async () => {
											throw Object.assign(new Error("direct write EIO"), { code: "EIO" });
										},
									});
								}
								const realClose = handle.close.bind(handle);
								return Object.assign(handle, {
									close: async () => {
										await realClose();
										throw Object.assign(new Error("direct close EIO"), { code: "EIO" });
									},
								});
							}
							return handle;
						},
					}),
				/Incomplete file written at .*hooks\.json/,
			);
			assert.equal(readFileSync(join(targetPlugin, "marker.txt"), "utf8"), "old-working-plugin");
			assert.equal(existsSync(join(targetPlugin, "hooks.json")), false);
			assert.equal(readdirSync(dirname(targetPlugin)).some((n) => n.endsWith(".bak")), false);
		}
		rmSync(targetPlugin, { recursive: true, force: true });

		// mkdir EACCES errors during directory restore also abort restoreNonClobbering, skip renameOp, and preserve .bak.
		mkdirSync(targetPlugin, { recursive: true });
		writeFileSync(join(targetPlugin, "marker.txt"), "old-dir-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-dir-plugin");
		let mkdirAttempt = 0;
		const restoreRenameCalls: Array<[string, string]> = [];
		let mkdirStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			mkdirStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						rename: async (from, to) => {
							restoreRenameCalls.push([from as string, to as string]);
							return rename(from, to);
						},
						mkdir: (async (p: Parameters<typeof mkdir>[0], opts?: Parameters<typeof mkdir>[1]) => {
							if (p === targetPlugin) {
								mkdirAttempt += 1;
								if (mkdirAttempt === 1) throw Object.assign(new Error("EIO"), { code: "EIO" });
								throw Object.assign(new Error("EACCES"), { code: "EACCES" });
							}
							return mkdir(p, opts);
						}) as typeof mkdir,
					}),
				/EIO/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.equal(
			restoreRenameCalls.some(([from, to]) => from.endsWith(".bak") && to === targetPlugin),
			false,
			"mkdir EACCES must abort restore before renameOp",
		);
		assert.match(mkdirStderr, /Preserved backup .* because restoring .* failed: .*EACCES/);
		const dirBaks = readdirSync(dirname(targetPlugin)).filter((n) => n.startsWith(".pi-bro-") && n.endsWith(".bak"));
		assert.equal(dirBaks.length, 1);
		assert.equal(readFileSync(join(dirname(targetPlugin), dirBaks[0]!, "marker.txt"), "utf8"), "old-dir-plugin");
		rmSync(join(dirname(targetPlugin), dirBaks[0]!), { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });

		// Post-mkdir non-empty replacement directory swap during restoreDirExclusive leaves replacement untouched and preserves .bak.
		rmSync(targetPlugin, { recursive: true, force: true });
		mkdirSync(targetPlugin, { recursive: true });
		if (process.platform !== "win32") chmodSync(targetPlugin, 0o750);
		writeFileSync(join(targetPlugin, "marker.txt"), "old-dir-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-dir-plugin");
		const swappedNonEmptyDir = join(rollbackRoot, "swapped-non-empty");
		rmSync(swappedNonEmptyDir, { recursive: true, force: true });
		mkdirSync(swappedNonEmptyDir, { recursive: true });
		writeFileSync(join(swappedNonEmptyDir, "keep.txt"), "concurrent-replacement");
		if (process.platform !== "win32") chmodSync(swappedNonEmptyDir, 0o700);
		let swapAfterMkdirCount = 0;
		let swapAfterMkdirStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			swapAfterMkdirStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						mkdir: (async (p: Parameters<typeof mkdir>[0], opts?: Parameters<typeof mkdir>[1]) => {
							if (p === targetPlugin) {
								swapAfterMkdirCount += 1;
								if (swapAfterMkdirCount === 1) throw Object.assign(new Error("EIO"), { code: "EIO" });
								await mkdir(p, opts);
								rmSync(targetPlugin, { recursive: true, force: true });
								renameSync(swappedNonEmptyDir, targetPlugin);
								return undefined;
							}
							return mkdir(p, opts);
						}) as typeof mkdir,
					}),
				/EIO/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.deepEqual(readdirSync(targetPlugin), ["keep.txt"]);
		assert.equal(readFileSync(join(targetPlugin, "keep.txt"), "utf8"), "concurrent-replacement");
		if (process.platform !== "win32") assert.equal(lstatSync(targetPlugin).mode & 0o777, 0o700);
		assert.match(swapAfterMkdirStderr, /Preserved backup .* Refusing to modify concurrently replaced directory/);
		const postMkdirBaks = readdirSync(dirname(targetPlugin)).filter((n) => n.startsWith(".pi-bro-") && n.endsWith(".bak"));
		assert.equal(postMkdirBaks.length, 1);
		assert.equal(readFileSync(join(dirname(targetPlugin), postMkdirBaks[0]!, "marker.txt"), "utf8"), "old-dir-plugin");
		rmSync(join(dirname(targetPlugin), postMkdirBaks[0]!), { recursive: true, force: true });
		rmSync(targetPlugin, { recursive: true, force: true });

		// Empty-directory swap after initial dirHandle+readdir check aborts before touching children or chmod and preserves .bak.
		mkdirSync(targetPlugin, { recursive: true });
		if (process.platform !== "win32") chmodSync(targetPlugin, 0o750);
		writeFileSync(join(targetPlugin, "marker.txt"), "old-dir-plugin");
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "marker.txt"), "new-dir-plugin");
		const swappedEmptyDir = join(rollbackRoot, "swapped-empty");
		rmSync(swappedEmptyDir, { recursive: true, force: true });
		mkdirSync(swappedEmptyDir, { recursive: true });
		if (process.platform !== "win32") chmodSync(swappedEmptyDir, 0o700);
		let swapOnBakCount = 0;
		let swappedOnReaddir = false;
		let swapEmptyStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			swapEmptyStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginStaging: stagingPlugin,
						hasExistingPlugin: true,
						mkdir: (async (p: Parameters<typeof mkdir>[0], opts?: Parameters<typeof mkdir>[1]) => {
							if (p === targetPlugin) {
								swapOnBakCount += 1;
								if (swapOnBakCount === 1) throw Object.assign(new Error("EIO"), { code: "EIO" });
							}
							return mkdir(p, opts);
						}) as typeof mkdir,
						readdir: (async (dir: Parameters<typeof readdir>[0], opts?: Parameters<typeof readdir>[1]) => {
							const entries = await readdir(dir, opts as undefined);
							if (!swappedOnReaddir && typeof dir === "string" && dir.endsWith(".bak")) {
								swappedOnReaddir = true;
								rmSync(targetPlugin, { recursive: true, force: true });
								renameSync(swappedEmptyDir, targetPlugin);
							}
							return entries;
						}) as typeof readdir,
					}),
				/EIO/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.deepEqual(readdirSync(targetPlugin), []);
		if (process.platform !== "win32") assert.equal(lstatSync(targetPlugin).mode & 0o777, 0o700);
		assert.match(swapEmptyStderr, /Preserved backup .* Refusing to modify concurrently replaced directory/);
		const swapEmptyBaks = readdirSync(dirname(targetPlugin)).filter((n) => n.startsWith(".pi-bro-") && n.endsWith(".bak"));
		assert.equal(swapEmptyBaks.length, 1);
		assert.equal(readFileSync(join(dirname(targetPlugin), swapEmptyBaks[0]!, "marker.txt"), "utf8"), "old-dir-plugin");
		rmSync(join(dirname(targetPlugin), swapEmptyBaks[0]!), { recursive: true, force: true });
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });

		// Non-hardlinkable regular-file restore uses O_CREAT|O_EXCL open('wx'), never overwriting a concurrent file or falling back to rename.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(targetBin, { recursive: true, force: true });
		writeFileSync(targetBin, "old-bin");
		const noLinkRenameCalls: Array<[string, string]> = [];
		let raceStderr = "";
		process.stderr.write = ((chunk: string | Uint8Array, encoding?: unknown, cb?: unknown) => {
			raceStderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			if (typeof encoding === "function") (encoding as () => void)();
			else if (typeof cb === "function") (cb as () => void)();
			return true;
		}) as typeof process.stderr.write;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginSymlinkTarget: nextPluginSrc,
						hasExistingPlugin: false,
						linkedBinPath: targetBin,
						cliTarget: cliEntry,
						hasExistingBin: true,
						rename: async (from, to) => {
							noLinkRenameCalls.push([from as string, to as string]);
							return rename(from, to);
						},
						link: async () => {
							throw Object.assign(new Error("EPERM"), { code: "EPERM" });
						},
						symlink: async (linkTarget, linkPath, type) => {
							if (linkPath === targetPlugin) {
								throw Object.assign(new Error("EACCES"), { code: "EACCES" });
							}
							return symlink(linkTarget, linkPath, type);
						},
						open: async (filePath, flags, mode) => {
							if ((filePath as string) === targetBin) {
								writeFileSync(targetBin, "raced-after-lstat");
							}
							return open(filePath, flags, mode);
						},
					}),
				/EACCES/,
			);
		} finally {
			process.stderr.write = origStderrWrite;
		}
		assert.equal(noLinkRenameCalls.some(([from, to]) => from.endsWith(".bak") && to === targetBin), false);
		assert.equal(readFileSync(targetBin, "utf8"), "raced-after-lstat");
		assert.match(raceStderr, /Preserved backup .* because restoring .* failed/);
		const racedBaks = readdirSync(dirname(targetBin)).filter((n) => n.startsWith(".agy-bro-") && n.endsWith(".bak"));
		assert.equal(racedBaks.length, 1);
		assert.equal(readFileSync(join(dirname(targetBin), racedBaks[0]!), "utf8"), "old-bin");
		rmSync(join(dirname(targetBin), racedBaks[0]!), { force: true });
		rmSync(targetBin, { force: true });

		// Happy-path non-hardlinkable regular-file restore recovers via open('wx') + fchmod, preserving 0750 mode under umask 0077.
		rmSync(targetPlugin, { recursive: true, force: true });
		writeFileSync(targetBin, "old-bin");
		if (process.platform !== "win32") chmodSync(targetBin, 0o750);
		const happyRestoreRenames: Array<[string, string]> = [];
		const prevBinUmask = process.platform !== "win32" ? process.umask(0o077) : 0;
		try {
			await assert.rejects(
				() =>
					commitStagedInstall({
						target: targetPlugin,
						pluginSymlinkTarget: nextPluginSrc,
						hasExistingPlugin: false,
						linkedBinPath: targetBin,
						cliTarget: cliEntry,
						hasExistingBin: true,
						rename: async (from, to) => {
							happyRestoreRenames.push([from as string, to as string]);
							return rename(from, to);
						},
						link: async () => {
							throw Object.assign(new Error("EPERM"), { code: "EPERM" });
						},
						symlink: async (linkTarget, linkPath, type) => {
							if (linkPath === targetPlugin) {
								throw Object.assign(new Error("EACCES"), { code: "EACCES" });
							}
							return symlink(linkTarget, linkPath, type);
						},
					}),
				/EACCES/,
			);
		} finally {
			if (process.platform !== "win32") process.umask(prevBinUmask);
		}
		assert.equal(happyRestoreRenames.some(([from, to]) => from.endsWith(".bak") && to === targetBin), false);
		assert.equal(readFileSync(targetBin, "utf8"), "old-bin");
		if (process.platform !== "win32") {
			assert.equal(lstatSync(targetBin).mode & 0o777, 0o750);
		}
		assert.equal(readdirSync(dirname(targetBin)).some((n) => n.endsWith(".bak")), false);
		rmSync(targetBin, { force: true });

		// Directory restore under umask 0077 and EPERM hardlink failure preserves exact 0750 modes across dir, subdir, and files.
		if (process.platform !== "win32") {
			rmSync(targetPlugin, { recursive: true, force: true });
			rmSync(stagingPlugin, { recursive: true, force: true });
			const subDir = join(targetPlugin, "dist");
			mkdirSync(subDir, { recursive: true });
			const subFile = join(subDir, "cli.js");
			writeFileSync(subFile, "#!/usr/bin/env node\n");
			chmodSync(subFile, 0o750);
			chmodSync(subDir, 0o750);
			chmodSync(targetPlugin, 0o750);
			mkdirSync(stagingPlugin, { recursive: true });
			writeFileSync(join(stagingPlugin, "marker.txt"), "new-dir-plugin");
			const prevDirUmask = process.umask(0o077);
			let failedUmaskPromote = false;
			try {
				await assert.rejects(
					() =>
						commitStagedInstall({
							target: targetPlugin,
							pluginStaging: stagingPlugin,
							hasExistingPlugin: true,
							link: async () => {
								throw Object.assign(new Error("EPERM"), { code: "EPERM" });
							},
							mkdir: (async (p: Parameters<typeof mkdir>[0], opts?: Parameters<typeof mkdir>[1]) => {
								if (!failedUmaskPromote && p === targetPlugin) {
									failedUmaskPromote = true;
									throw Object.assign(new Error("EIO"), { code: "EIO" });
								}
								return mkdir(p, opts);
							}) as typeof mkdir,
						}),
					/EIO/,
				);
			} finally {
				process.umask(prevDirUmask);
			}
			assert.equal(lstatSync(targetPlugin).mode & 0o777, 0o750);
			assert.equal(lstatSync(subDir).mode & 0o777, 0o750);
			assert.equal(lstatSync(subFile).mode & 0o777, 0o750);
			assert.equal(readdirSync(dirname(targetPlugin)).some((n) => n.endsWith(".bak")), false);
			rmSync(targetPlugin, { recursive: true, force: true });
		}

		// Delayed handle.close() error on private temp staging removes temp/empty dir without publishing target.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "hooks.json"), "{\"ok\":true}\n");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					link: async () => {
						throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
					},
					open: async (filePath, flags, mode) => {
						const handle = await open(filePath, flags, mode);
						if ((filePath as string).endsWith(".tmp")) {
							const realClose = handle.close.bind(handle);
							return Object.assign(handle, {
								close: async () => {
									await realClose();
									throw Object.assign(new Error("delayed close EIO"), { code: "EIO" });
								},
							});
						}
						return handle;
					},
				}),
			/delayed close EIO/,
		);
		assert.equal(existsSync(targetPlugin), false);

		// Delayed handle.close() error on direct public fallback throws explicit incomplete error and leaves public file in place.
		rmSync(targetPlugin, { recursive: true, force: true });
		rmSync(stagingPlugin, { recursive: true, force: true });
		mkdirSync(stagingPlugin, { recursive: true });
		writeFileSync(join(stagingPlugin, "hooks.json"), "{\"ok\":true}\n");
		await assert.rejects(
			() =>
				commitStagedInstall({
					target: targetPlugin,
					pluginStaging: stagingPlugin,
					hasExistingPlugin: false,
					link: async () => {
						throw Object.assign(new Error("EPERM"), { code: "EPERM" });
					},
					open: async (filePath, flags, mode) => {
						const handle = await open(filePath, flags, mode);
						if ((filePath as string) === join(targetPlugin, "hooks.json")) {
							const realClose = handle.close.bind(handle);
							return Object.assign(handle, {
								close: async () => {
									await realClose();
									throw Object.assign(new Error("delayed close EIO"), { code: "EIO" });
								},
							});
						}
						return handle;
					},
				}),
			/Incomplete file written at .*hooks\.json while installing plugin \(copy left in place\): .*delayed close EIO/,
		);
		assert.equal(existsSync(join(targetPlugin, "hooks.json")), true);
		assert.equal(readdirSync(targetPlugin).some((n) => n.endsWith(".tmp")), false);
	});
});

test("CLI arg parsing, cross-cwd isolation, show /clear persistence, and advisor-steer validation behave safely", async () => {
	await withTempWorkspace(async ({ root, workspaceDir, fakeBinDir, env }) => {
		createFakeAgyBinary(fakeBinDir);
		// Free-text flags pass through verbatim; bad option flags fail; --session/--transcript work after show turns.
		const parsedSimplify = parseCliArgs(["simplify", "text", "-v", "--help"]);
		assert.equal(parsedSimplify.command, "simplify");
		assert.equal(parsedSimplify.version, false);
		assert.equal(parsedSimplify.help, false);
		assert.deepEqual(parsedSimplify.positionals, ["text", "-v", "--help"]);

		const parsedShow = parseCliArgs(["show", "2", "--session", "conv-1"]);
		assert.equal(parsedShow.command, "show");
		assert.equal(parsedShow.sessionId, "conv-1");
		assert.deepEqual(parsedShow.positionals, ["2"]);

		const parsedLatest = parseCliArgs(["simplify", "latest", "--session=conv-2"]);
		assert.equal(parsedLatest.command, "simplify");
		assert.equal(parsedLatest.sessionId, "conv-2");
		assert.deepEqual(parsedLatest.positionals, ["latest"]);

		const parsedEndOfOpts = parseCliArgs(["simplify", "text", "--", "--session", "literal"]);
		assert.equal(parsedEndOfOpts.sessionId, undefined);
		assert.deepEqual(parsedEndOfOpts.positionals, ["text", "--session", "literal"]);

		const parsedElevate = parseCliArgs(["elevate", "fix", "--foo"]);
		assert.equal(parsedElevate.command, "elevate");
		assert.deepEqual(parsedElevate.positionals, ["fix", "--foo"]);

		assert.throws(() => parseCliArgs(["--session", "--plain"]), /--session requires/);
		assert.throws(() => parseCliArgs(["--transcript", "--force"]), /--transcript requires/);

		// listAgyModels surfaces configured doctorCommand instead of defaulting to /bro doctor.
		await assert.rejects(
			() =>
				listAgyModels(
					{ exec: async () => ({ stdout: "", stderr: "agy failed", code: 1, killed: false }) } as never,
					undefined,
					"agy-bro doctor",
				),
			/agy-bro doctor/,
		);

		const otherRepo = join(root, "other-repo");
		mkdirSync(otherRepo, { recursive: true });
		const otherTranscript = join(otherRepo, "transcript_full.jsonl");
		writeFileSync(otherTranscript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Other repo" })}\n`);

		await withProcessEnv(env, workspaceDir, async () => {
			await upsertLiveSession({
				conversationId: "conv-other-repo",
				transcriptPath: otherTranscript,
				cwd: otherRepo,
				pid: process.pid,
				lastEvent: "SessionStart",
				status: "active",
			});

			// Non-required session resolution in workspaceDir must NOT attach to otherRepo!
			const resolved = await resolveCliSession(parseCliArgs(["elevate"]), {
				requireSession: false,
				allowInteractivePicker: false,
				allowCrossCwdFallback: false,
			});
			assert.equal(resolved.cwd, workspaceDir);
			assert.equal(resolved.persistPrivate, false);
			assert.equal(resolved.conversationId, undefined);

			// Required session resolution without CWD match must NEVER silently auto-attach cross-workspace in non-interactive mode.
			await assert.rejects(
				() =>
					resolveCliSession(parseCliArgs(["overthink"]), {
						requireSession: true,
						allowInteractivePicker: false,
					}),
				/No live Antigravity session found for .* Pass --session <id> or --transcript <path>/,
			);

			// Show /clear persistence: saved non-empty Show thread cleared to empty must append cleared snapshot.
			const convShow = "conv-show-clear";
			await appendPrivateEntry(convShow, SHOW_SESSION_ENTRY, {
				thread: {
					turns: [{ request: "diagram", summary: "Summary", viewTitles: ["Flow"] }],
					currentViews: [{ kind: "mermaid", title: "Flow", source: "flowchart TD\nA-->B" }],
				},
			});
			const branchBefore = await readPrivateEntries(convShow);
			const snapshots = privateSessionEntrySnapshots(branchBefore);
			const restoredBefore = restorePrivateBroState(branchBefore);
			assert.equal(restoredBefore.show?.turns.length, 1);

			const clearedThread = resolveShowThread({ turns: [], currentViews: [] });
			const savedEmpty = await saveAgyShowThread(convShow, snapshots, clearedThread);
			assert.equal(savedEmpty, true);
			const branchAfter = await readPrivateEntries(convShow);
			assert.equal(restorePrivateBroState(branchAfter).show?.turns.length, 0);

			// Explicit --transcript runs derive distinct Show viewer sessionFile keys from their resolved transcript paths.
			const secondTranscript = join(otherRepo, "second_transcript.jsonl");
			writeFileSync(secondTranscript, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Second" })}\n`);
			const txA = await resolveCliSession(parseCliArgs(["show", "--transcript", otherTranscript]), { requireSession: true });
			const txB = await resolveCliSession(parseCliArgs(["show", "--transcript", secondTranscript]), { requireSession: true });
			assert.equal(txA.sessionManager.getSessionFile(), resolve(otherTranscript));
			assert.equal(txB.sessionManager.getSessionFile(), resolve(secondTranscript));
			assert.notEqual(txA.sessionManager.getSessionFile(), txB.sessionManager.getSessionFile());

			// doctor --plain still opens even if a tracked CWD session has a corrupt/non-regular private sidecar.
			await upsertLiveSession({
				conversationId: "conv-doctor-broken",
				transcriptPath: join(workspaceDir, "missing.jsonl"),
				cwd: workspaceDir,
				pid: process.pid,
				lastEvent: "SessionStart",
				status: "active",
			});
			const brokenSidecarDir = join(env.PI_BRO_AGY_DIR!, "sessions");
			mkdirSync(brokenSidecarDir, { recursive: true });
			symlinkSync(otherTranscript, join(brokenSidecarDir, "conv-doctor-broken.jsonl"));
			const doctorWithBrokenSession = spawnSync(process.execPath, [cliEntry, "doctor", "--plain"], {
				cwd: workspaceDir,
				env,
				encoding: "utf8",
				timeout: 15_000,
			});
			assert.equal(doctorWithBrokenSession.status, 0, doctorWithBrokenSession.stderr);
			assert.match(doctorWithBrokenSession.stdout, /# Bro doctor/);

			// advisor-steer --transcript without --session fails cleanly with configured advisor steering path.
			await assert.rejects(
				() => runCli(["--transcript", otherTranscript, "advisor-steer"]),
				/`--transcript` without `--session` is read-only/,
			);
		});
	});
});
