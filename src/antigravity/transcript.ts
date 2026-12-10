import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { OverthinkProjectionLike } from "../overthink-state.ts";
import { isValidConversationId, privateSessionFile, readRegularFileNoFollow } from "./session-store.ts";
import { isRecord } from "../util.ts";

const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function stepUsage(step: Record<string, unknown>) {
	const input = typeof step.input_tokens === "number" && Number.isFinite(step.input_tokens) ? step.input_tokens : 0;
	const output = typeof step.output_tokens === "number" && Number.isFinite(step.output_tokens) ? step.output_tokens : 0;
	const cacheRead = typeof step.cache_read_tokens === "number" && Number.isFinite(step.cache_read_tokens) ? step.cache_read_tokens : 0;
	return {
		...ZERO_USAGE,
		input,
		output,
		cacheRead,
		totalTokens: input + output + cacheRead,
	};
}

function stepTimestamp(step: Record<string, unknown>, fallbackIndex: number): { iso: string; ms: number } {
	const createdAt = typeof step.created_at === "string" && step.created_at.trim() ? step.created_at.trim() : undefined;
	const parsed = createdAt ? Date.parse(createdAt) : Number.NaN;
	if (createdAt && Number.isFinite(parsed)) {
		return { iso: createdAt, ms: parsed };
	}
	return { iso: new Date(fallbackIndex * 1000).toISOString(), ms: fallbackIndex * 1000 };
}

function stringText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function extractCallId(record: Record<string, unknown>, includeGenericId = true): string | undefined {
	const keys = includeGenericId ? ["tool_call_id", "call_id", "id"] : ["tool_call_id", "call_id"];
	for (const key of keys) {
		const raw = record[key];
		if (typeof raw === "string" && raw.trim()) return raw.trim();
	}
	return undefined;
}

function combineToolResultText(step: Record<string, unknown>): string {
	const parts: string[] = [];
	const content = stringText(step.content);
	const output = stringText(step.output);
	const err = stringText(step.error);
	const message = stringText(step.message);

	if (content.trim()) parts.push(content);
	else if (output.trim()) parts.push(output);

	if (err.trim() && !parts.some((p) => p.includes(err.trim()))) {
		parts.push(`Error: ${err.trim()}`);
	}
	if (!parts.length && message.trim()) parts.push(message);
	return parts.join("\n\n");
}

function normalizeStopReason(statusUpper: string, hasToolCalls: boolean): string {
	if (statusUpper === "CANCELED" || statusUpper === "CANCELLED") return "aborted";
	if (statusUpper === "ERROR" || statusUpper === "INVALID") return "error";
	// A PLANNER_RESPONSE can include both explanatory text AND tool_calls in the same step;
	// whenever tool_calls exist it must be treated as an intermediate toolUse turn, never final stop.
	if (hasToolCalls) return "toolUse";
	if (statusUpper === "RUNNING") return "pending";
	return "stop";
}

export function parseAgyTranscriptText(text: string): SessionEntry[] {
	const entries: SessionEntry[] = [];
	const pendingToolCalls: Array<{ id: string; name: string; hostId?: string }> = [];
	const seenIds = new Set<string>();
	const seenToolCallIds = new Set<string>();
	let toolCallSeq = 0;
	let lastId: string | null = null;

	const allocId = (stepKey: string) => {
		const base = `agy_step_${stepKey}`;
		if (!seenIds.has(base)) {
			seenIds.add(base);
			return base;
		}
		let suffix = 2;
		while (seenIds.has(`${base}_${suffix}`)) suffix += 1;
		const unique = `${base}_${suffix}`;
		seenIds.add(unique);
		return unique;
	};

	const allocToolCallId = (stepKey: string, callIdx: number, hostId?: string): string => {
		const candidate = hostId ?? `agy_tc_${++toolCallSeq}_${stepKey}_${callIdx}`;
		if (!seenToolCallIds.has(candidate)) {
			seenToolCallIds.add(candidate);
			return candidate;
		}
		let suffix = 2;
		while (seenToolCallIds.has(`${candidate}_${suffix}`)) suffix += 1;
		const unique = `${candidate}_${suffix}`;
		seenToolCallIds.add(unique);
		return unique;
	};

	const pushEntry = (id: string, timestamp: string, message: Record<string, unknown>) => {
		const entry = {
			type: "message",
			id,
			parentId: lastId,
			timestamp,
			message,
		} as unknown as SessionEntry;
		entries.push(entry);
		lastId = id;
	};

	const lines = text.split(/\r?\n/);
	for (let rowIndex = 0; rowIndex < lines.length; rowIndex += 1) {
		const rawLine = lines[rowIndex]!.trim();
		if (!rawLine) continue;
		let step: unknown;
		try {
			step = JSON.parse(rawLine) as unknown;
		} catch {
			continue;
		}
		if (!isRecord(step) || typeof step.type !== "string") continue;

		const stepKey = typeof step.step_index === "number" && Number.isInteger(step.step_index)
			? String(step.step_index)
			: `row_${rowIndex}`;
		const { iso, ms } = stepTimestamp(step, rowIndex + 1);
		const statusUpper = typeof step.status === "string" ? step.status.toUpperCase() : "";

		switch (step.type) {
			case "USER_INPUT": {
				pendingToolCalls.length = 0;
				const contentText = stringText(step.content);
				const id = allocId(stepKey);
				pushEntry(id, iso, {
					role: "user",
					content: contentText.trim() ? [{ type: "text", text: contentText }] : [],
					timestamp: ms,
				});
				break;
			}

			case "PLANNER_RESPONSE": {
				const isCanceled = statusUpper === "CANCELED" || statusUpper === "CANCELLED";
				const contentParts: Array<Record<string, unknown>> = [];
				const responseText = stringText(step.content);
				if (responseText.trim()) {
					contentParts.push({ type: "text", text: responseText });
				}
				const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
				let emittedCalls = 0;
				for (let callIdx = 0; callIdx < toolCalls.length; callIdx += 1) {
					const call = toolCalls[callIdx];
					if (!isRecord(call)) continue;
					const hostId = extractCallId(call, true);
					const tcId = allocToolCallId(stepKey, callIdx, hostId);
					const name = typeof call.name === "string" && call.name.trim() ? call.name.trim() : "tool";
					const args = call.args !== undefined ? call.args : {};
					contentParts.push({ type: "toolCall", id: tcId, name, arguments: args });
					if (!isCanceled) {
						pendingToolCalls.push({ id: tcId, name, hostId });
					}
					emittedCalls += 1;
				}
				const stopReason = normalizeStopReason(statusUpper, emittedCalls > 0);
				const errText = stringText(step.error).trim() || stringText(step.message).trim();
				if (stopReason === "error" && contentParts.length === 0) {
					contentParts.push({ type: "text", text: errText || "Antigravity planner error." });
				}
				if (contentParts.length === 0 && stopReason !== "error") break;

				const id = allocId(stepKey);
				pushEntry(id, iso, {
					role: "assistant",
					content: contentParts,
					api: "antigravity",
					provider: "antigravity",
					model: typeof step.model === "string" && step.model.trim() ? step.model.trim() : "antigravity",
					usage: stepUsage(step),
					stopReason,
					...(stopReason === "error" ? { errorMessage: errText || "Antigravity planner error." } : {}),
					timestamp: ms,
				});
				break;
			}

			case "GENERIC": {
				// Skip all intermediate RUNNING tool updates (even with partial output) so they never consume pending calls early.
				if (statusUpper === "RUNNING") break;
				const resultText = combineToolResultText(step);
				const explicitCallId = extractCallId(step, false);
				const candidateId = explicitCallId ?? (typeof step.id === "string" && step.id.trim() ? step.id.trim() : undefined);
				let pending: { id: string; name: string; hostId?: string } | undefined;
				if (candidateId) {
					const idx = pendingToolCalls.findIndex((item) => item.hostId === candidateId || item.id === candidateId);
					if (idx !== -1) {
						pending = pendingToolCalls.splice(idx, 1)[0];
					}
				}
				if (!pending && !explicitCallId) {
					pending = pendingToolCalls.shift();
				}
				const toolCallId = pending?.id ?? candidateId ?? `agy_tc_unmatched_${++toolCallSeq}_${stepKey}`;
				const toolName = pending?.name ?? (typeof step.tool_name === "string" && step.tool_name.trim() ? step.tool_name.trim() : "tool");
				const isError = statusUpper === "ERROR" || statusUpper === "INVALID";
				const id = allocId(stepKey);
				pushEntry(id, iso, {
					role: "toolResult",
					toolCallId,
					toolName,
					content: [{ type: "text", text: resultText }],
					isError,
					timestamp: ms,
				});
				break;
			}

			case "ERROR_MESSAGE": {
				const errText = stringText(step.error).trim() || stringText(step.message).trim() || stringText(step.content).trim() || "Antigravity error.";
				const id = allocId(stepKey);
				pushEntry(id, iso, {
					role: "assistant",
					content: [{ type: "text", text: errText }],
					api: "antigravity",
					provider: "antigravity",
					model: "antigravity",
					usage: ZERO_USAGE,
					stopReason: "error",
					errorMessage: errText,
					timestamp: ms,
				});
				break;
			}

			case "SYSTEM_MESSAGE":
			case "CHECKPOINT":
			default:
				// System instructions and checkpoints are internal host scaffolding, never user messages.
				break;
		}
	}

	return entries;
}

export async function readAgyTranscript(
	filePath: string,
	options: { optional?: boolean } = {},
): Promise<SessionEntry[]> {
	const raw = await readRegularFileNoFollow(filePath, MAX_TRANSCRIPT_BYTES, {
		allowMissing: options.optional,
		nonRegularMessage: `Refusing non-regular transcript path: ${filePath}`,
		tooLargeMessage: `Transcript exceeds ${MAX_TRANSCRIPT_BYTES} bytes: ${filePath}`,
	});
	return raw === undefined ? [] : parseAgyTranscriptText(raw);
}

export type AgySessionManagerOptions = {
	conversationId: string;
	transcriptPath?: string;
	sessionFile?: string;
	cwd: string;
	transcriptEntries?: readonly SessionEntry[];
	initialPrivateEntries?: readonly SessionEntry[];
};

export type AgySessionManager = {
	readonly conversationId: string;
	readonly transcriptPath?: string;
	readonly cwd: string;
	getBranch(): SessionEntry[];
	getEntries(): SessionEntry[];
	getSessionId(): string;
	getSessionFile(): string | undefined;
	buildSessionProjection(): OverthinkProjectionLike;
	addPrivateEntry(entry: SessionEntry): void;
};

export function buildAgySessionProjection(entries: readonly SessionEntry[]): OverthinkProjectionLike {
	const messageEntries = entries.filter((entry): entry is Extract<SessionEntry, { type: "message" }> => {
		if (entry.type !== "message") return false;
		const msg = entry.message as { role?: string; stopReason?: string };
		return !(msg.role === "assistant" && (msg.stopReason === "abort" || msg.stopReason === "aborted"));
	});
	return {
		entries: messageEntries.map((sourceEntry) => ({
			sourceEntry,
			messages: [sourceEntry.message],
		})),
		messages: messageEntries.map((entry) => entry.message),
	};
}

export function createAgySessionManager(options: AgySessionManagerOptions): AgySessionManager {
	const transcriptEntries: SessionEntry[] = [...(options.transcriptEntries ?? [])];
	const privateEntries: SessionEntry[] = [...(options.initialPrivateEntries ?? [])];
	const sessionFile = "sessionFile" in options
		? options.sessionFile
		: isValidConversationId(options.conversationId)
			? privateSessionFile(options.conversationId)
			: options.transcriptPath;

	return {
		conversationId: options.conversationId,
		transcriptPath: options.transcriptPath,
		cwd: options.cwd,
		getBranch() {
			return [...transcriptEntries, ...privateEntries];
		},
		getEntries() {
			return [...transcriptEntries, ...privateEntries];
		},
		getSessionId() {
			return options.conversationId;
		},
		getSessionFile() {
			return sessionFile;
		},
		buildSessionProjection(): OverthinkProjectionLike {
			return buildAgySessionProjection(transcriptEntries);
		},
		addPrivateEntry(entry: SessionEntry) {
			privateEntries.push(entry);
		},
	};
}
