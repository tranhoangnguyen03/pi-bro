import "./env-agy.ts";
import { readFileSync, realpathSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import {
	ADVISOR_TOOL_NAME,
	advisorAttemptLabel,
	buildAdvisorSnapshotFromInput,
	isAgyAdvisorToolCall,
	readAdvisorSteering,
	resolveAdvisorState,
	runAdvisor,
	TerminalConsultError,
} from "../advisor-core.ts";
import { stopActiveBackendExecutions } from "../backend.ts";
import { buildAdvisorPrompt } from "../prompt.ts";
import { readMemoryStore, renderUserMemory, type MemoryReadOptions } from "../remember-store.ts";
import { readSettings, selectionForCapability } from "../settings.ts";
import { errorMessage, isRecord } from "../util.ts";
import { isValidConversationId, readLiveSession, readPrivateEntries } from "./session-store.ts";
import { readAgyTranscript } from "./transcript.ts";

declare const __BRO_PKG_VERSION__: string | undefined;

function readFallbackVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: string };
		return pkg.version ?? "0.0.0-dev";
	} catch {
		return "0.0.0-dev";
	}
}

const MCP_VERSION = typeof __BRO_PKG_VERSION__ === "string" ? __BRO_PKG_VERSION__ : readFallbackVersion();
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

type JsonRpcId = string | number;

type InFlightEntry = {
	id: JsonRpcId;
	kind: "read" | "advisor";
	controller: AbortController;
	replied: boolean;
};

const ABOUT_USER_TOOL = {
	name: "about_user",
	description:
		"Read user-approved personal memories in bounded pages. Continue with offset, query by topic, or expand IDs for source and exceptions. Current requests override standing preferences. No write access.",
	inputSchema: {
		type: "object",
		properties: {
			query: { type: "string", description: "Topic to find relevant user memories" },
			expand: { type: "array", items: { type: "string" }, description: "Stable memory IDs to unfold", maxItems: 12 },
			offset: { type: "integer", minimum: 0, description: "Zero-based start for overview or search" },
			limit: { type: "integer", minimum: 1, maximum: 30, description: "Page size" },
		},
	},
};

const BRO_ADVISOR_TOOL = {
	name: ADVISOR_TOOL_NAME,
	description:
		"Consult a fresh, independent process of the configured advisor backend for a second opinion mid-task. It has real workspace tool access with permissions auto-approved and is instructed to use the captured snapshot first, inspect files only when needed, and leave edits to you. Do not prepare a summary first: Bro captures conversation context and any human-set steering priorities automatically.",
	inputSchema: {
		type: "object",
		properties: {
			question: {
				type: "string",
				description: "Optional question to focus the consultation on. Leave unset for general advice on the current state.",
			},
		},
		additionalProperties: false,
	},
};

function idKey(id: unknown): string | undefined {
	if (typeof id === "string") return `s:${id}`;
	if (typeof id === "number" && Number.isFinite(id)) return `n:${id}`;
	return undefined;
}

function normalizeToolName(rawName: string): string {
	if (rawName.includes("/")) return rawName.split("/").pop() ?? rawName;
	if (rawName.includes(":")) return rawName.split(":").pop() ?? rawName;
	return rawName;
}

function parseAboutUserArgs(args: Record<string, unknown>): MemoryReadOptions {
	const options: MemoryReadOptions = {};
	if (typeof args.query === "string") options.query = args.query;
	if (Array.isArray(args.expand)) {
		options.expand = args.expand.filter((item): item is string => typeof item === "string");
	}
	if (typeof args.offset === "number" && Number.isInteger(args.offset) && args.offset >= 0) {
		options.offset = args.offset;
	}
	if (typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1) {
		options.limit = args.limit;
	}
	return options;
}

export async function resolveAdvisorTarget(
	meta: Record<string, unknown> | undefined,
): Promise<{ conversationId: string; transcriptPath: string; cwd: string }> {
	const rawMetaConv = meta?.["antigravity.google/conversation_id"];
	if (!isValidConversationId(rawMetaConv)) {
		throw new Error(
			"Cannot determine Antigravity conversation ID for bro_advisor from host MCP metadata. Ensure Antigravity provides `antigravity.google/conversation_id`.",
		);
	}
	const conversationId = rawMetaConv;

	const live = await readLiveSession(conversationId);
	if (!live) {
		throw new Error(
			`No active hook session record found for Antigravity conversation ${conversationId}. Check that the pi-bro Antigravity plugin hooks are enabled and start a fresh session.`,
		);
	}

	const transcriptPath = live.transcriptPath.trim();
	if (!transcriptPath || !isAbsolute(transcriptPath)) {
		throw new Error(
			`No valid transcript path recorded for conversation ${conversationId}. Check that pi-bro SessionStart/PreInvocation hooks ran cleanly.`,
		);
	}

	let transcriptStat;
	try {
		transcriptStat = await lstat(transcriptPath);
	} catch (error) {
		throw new Error(`Transcript file unavailable for conversation ${conversationId} (${transcriptPath}): ${errorMessage(error)}`);
	}
	if (!transcriptStat.isFile() || transcriptStat.isSymbolicLink()) {
		throw new Error(`Refusing non-regular transcript path for conversation ${conversationId}: ${transcriptPath}`);
	}
	if (transcriptStat.size > MAX_TRANSCRIPT_BYTES) {
		throw new Error(`Transcript file exceeds ${MAX_TRANSCRIPT_BYTES} bytes: ${transcriptPath}`);
	}

	const cwd = live.cwd.trim();
	if (!cwd || !isAbsolute(cwd)) {
		throw new Error(
			`No valid workspace cwd recorded for conversation ${conversationId}. Check that pi-bro plugin hooks ran cleanly.`,
		);
	}
	let cwdStat;
	try {
		cwdStat = await stat(cwd);
	} catch (error) {
		throw new Error(`Workspace directory unavailable for conversation ${conversationId} (${cwd}): ${errorMessage(error)}`);
	}
	if (!cwdStat.isDirectory()) {
		throw new Error(`Recorded workspace cwd is not a directory: ${cwd}`);
	}

	return { conversationId, transcriptPath, cwd };
}

export async function executeBroAdvisorMcp(
	rawArgs: Record<string, unknown>,
	meta: Record<string, unknown> | undefined,
	signal: AbortSignal,
	emitProgress?: (message: string) => void,
): Promise<string> {
	// Never read _bro_conv / _bro_transcript / _bro_cwd from model tool arguments; bind strictly to host metadata + hook store.
	const { conversationId, transcriptPath, cwd } = await resolveAdvisorTarget(meta);
	const question = typeof rawArgs.question === "string" ? rawArgs.question.trim() || undefined : undefined;

	const [transcriptEntries, privateEntries, durableSteering, settings] = await Promise.all([
		readAgyTranscript(transcriptPath, { optional: false }),
		readPrivateEntries(conversationId),
		readAdvisorSteering(),
		readSettings(),
	]);
	signal.throwIfAborted();

	const sessionSteering = resolveAdvisorState(privateEntries).steering;
	const selection = selectionForCapability(settings, "advisor");
	const backend = selection.backend ?? "agy";
	if (backend === "pi") {
		throw new Error("The in-process Pi backend is unavailable in Antigravity MCP. Run `agy-bro config` to select Agy, Codex, or Claude.");
	}

	const snapshot = buildAdvisorSnapshotFromInput({
		systemPromptUnavailableLabel: "(Antigravity system instructions are not exposed to MCP tools)",
		toolsUnavailableLabel: "(Antigravity active tool list is not exposed to MCP tools)",
		entries: transcriptEntries as unknown as Record<string, unknown>[],
		isSelfToolCall: isAgyAdvisorToolCall,
	});
	const prompt = buildAdvisorPrompt(
		{ durable: durableSteering, session: sessionSteering },
		snapshot.text,
		question,
	);

	const run = await runAdvisor(
		prompt,
		selection,
		cwd,
		signal,
		undefined,
		emitProgress
			? (details) => {
					emitProgress(advisorAttemptLabel({ ...details, backend }));
				}
			: undefined,
	);
	return run.advice;
}

export function startMcpServer(): void {
	const activeRequests = new Map<string, InFlightEntry>();
	let shuttingDown = false;
	let shutdownPromise: Promise<void> | undefined;

	const sendMessage = (msg: Record<string, unknown>) => {
		if (!process.stdout.writable || process.stdout.destroyed) return;
		try {
			process.stdout.write(`${JSON.stringify(msg)}\n`);
		} catch {
			// Ignore broken pipe writes while shutting down.
		}
	};

	const sendResult = (id: JsonRpcId, result: unknown) => {
		sendMessage({ jsonrpc: "2.0", id, result });
	};

	const sendError = (id: JsonRpcId | null, code: number, message: string) => {
		sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
	};

	const shutdown = (abortAll = true): Promise<void> => {
		shuttingDown = true;
		for (const [key, entry] of activeRequests.entries()) {
			if (!abortAll && entry.kind === "read") continue;
			activeRequests.delete(key);
			entry.replied = true;
			entry.controller.abort();
		}
		if (!shutdownPromise) {
			shutdownPromise = stopActiveBackendExecutions().catch(() => undefined);
		}
		return shutdownPromise;
	};

	process.stdout.on("error", () => {
		void shutdown(true);
	});
	process.once("SIGTERM", () => {
		void shutdown(true).finally(() => process.exit(0));
	});
	process.once("SIGINT", () => {
		void shutdown(true).finally(() => process.exit(0));
	});
	process.stdin.once("end", () => {
		void shutdown(false);
	});
	process.stdin.once("close", () => {
		void shutdown(false);
	});
	process.stdin.on("error", () => {
		void shutdown(false);
	});

	const handleCall = async (id: JsonRpcId, params: Record<string, unknown>) => {
		if (shuttingDown) {
			sendError(id, -32800, "Server shutting down.");
			return;
		}
		if (process.env.BRO_INTERNAL_CHILD === "1") {
			sendError(id, -32601, "Tools are disabled inside internal Bro child processes.");
			return;
		}
		const rawToolName = typeof params.name === "string" ? params.name : "";
		const shortName = normalizeToolName(rawToolName);
		const rawArgs = isRecord(params.arguments) ? params.arguments : {};
		const meta = isRecord(params._meta) ? params._meta : undefined;
		const key = idKey(id)!;
		if (activeRequests.has(key)) {
			sendError(id, -32600, `Duplicate in-flight request id: ${String(id)}`);
			return;
		}
		if (shortName !== "about_user" && shortName !== ADVISOR_TOOL_NAME) {
			sendError(id, -32601, `Unknown tool: ${rawToolName}`);
			return;
		}

		const controller = new AbortController();
		const entry: InFlightEntry = {
			id,
			kind: shortName === "about_user" ? "read" : "advisor",
			controller,
			replied: false,
		};
		activeRequests.set(key, entry);

		try {
			if (shortName === "about_user") {
				try {
					const store = await readMemoryStore();
					const text = renderUserMemory(store, parseAboutUserArgs(rawArgs));
					if (!entry.replied && !controller.signal.aborted) {
						entry.replied = true;
						activeRequests.delete(key);
						sendResult(id, { content: [{ type: "text", text }] });
					}
				} catch (error) {
					if (!entry.replied) {
						entry.replied = true;
						activeRequests.delete(key);
						sendResult(id, { content: [{ type: "text", text: errorMessage(error) }], isError: true });
					}
				}
				return;
			}

			const progressToken = meta?.progressToken as string | number | undefined;
			let progressStep = 0;
			const emitProgress = progressToken !== undefined && progressToken !== null
				? (message: string) => {
						if (entry.replied || controller.signal.aborted) return;
						progressStep += 1;
						sendMessage({
							jsonrpc: "2.0",
							method: "notifications/progress",
							params: { progressToken, progress: progressStep, message },
						});
					}
				: undefined;

			try {
				const advice = await executeBroAdvisorMcp(rawArgs, meta, controller.signal, emitProgress);
				if (!entry.replied) {
					entry.replied = true;
					activeRequests.delete(key);
					sendResult(id, { content: [{ type: "text", text: advice }] });
				}
			} catch (error) {
				if (!entry.replied) {
					entry.replied = true;
					activeRequests.delete(key);
					if (error instanceof TerminalConsultError && error.status === "cancelled") {
						sendError(id, -32800, error.message);
					} else {
						sendResult(id, { content: [{ type: "text", text: errorMessage(error) }], isError: true });
					}
				}
			}
		} finally {
			if (activeRequests.get(key) === entry) {
				activeRequests.delete(key);
			}
		}
	};

	const handleMessage = (msg: unknown) => {
		if (!isRecord(msg)) return;
		const id = msg.id as JsonRpcId | undefined;
		const method = typeof msg.method === "string" ? msg.method : "";
		const params = isRecord(msg.params) ? msg.params : {};

		if (method === "notifications/initialized" || method === "initialized") {
			return;
		}

		if (method === "notifications/cancelled") {
			const key = idKey(params.requestId);
			if (!key) return;
			const entry = activeRequests.get(key);
			if (entry) {
				activeRequests.delete(key);
				if (!entry.replied) {
					entry.replied = true;
					sendError(entry.id, -32800, "Cancelled");
				}
				entry.controller.abort();
			}
			return;
		}

		if (id === undefined || (typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id)))) {
			return;
		}

		if (method === "initialize") {
			const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
			const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
			sendResult(id, {
				protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "pi-bro", version: MCP_VERSION },
			});
			return;
		}

		if (method === "ping") {
			sendResult(id, {});
			return;
		}

		if (method === "tools/list") {
			if (process.env.BRO_INTERNAL_CHILD === "1") {
				sendResult(id, { tools: [] });
				return;
			}
			sendResult(id, { tools: [ABOUT_USER_TOOL, BRO_ADVISOR_TOOL] });
			return;
		}

		if (method === "tools/call") {
			void handleCall(id, params);
			return;
		}

		sendError(id, -32601, `Method not found: ${method}`);
	};

	let buffer = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk: string) => {
		buffer += chunk;
		let nl: number;
		while ((nl = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line) continue;
			try {
				handleMessage(JSON.parse(line) as unknown);
			} catch {
				sendError(null, -32700, "Parse error");
			}
		}
	});
}

function isMainEntrypoint(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(realpathSync(entry)).href === import.meta.url;
	} catch {
		return false;
	}
}

if (isMainEntrypoint()) {
	startMcpServer();
}
