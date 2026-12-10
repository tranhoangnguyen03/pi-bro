import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { execute as executeBackend, type BackendSelection } from "./backend.ts";
import { convertToLlm } from "./convert-llm.ts";
import { getSharedDir } from "./paths.ts";
import { MAX_ADVISOR_STEERING_CHARS } from "./prompt.ts";
import { type BackendName } from "./settings.ts";
import { errorMessage, isRecord } from "./util.ts";

export const ADVISOR_STEERING_ENTRY = "bro-advisor-steering";
export const ADVISOR_TOOL_NAME = "bro_advisor";
export const ADVISOR_STATUS_BAR_KEY = "bro-advisor";
export const ADVISOR_COMPATIBILITY = "Pi >=1.3.0; Agy >=1.1.15";

export function advisorSteeringFile(): string {
	return join(getSharedDir(), "bro-advisor.md");
}

const MAX_ADVISOR_STEERING_FILE_BYTES = 64 * 1024;

export type AdvisorState = { steering: string };

export function resolveAdvisorState(branch: readonly { type?: string; customType?: string; data?: unknown }[]): AdvisorState {
	let steering = "";
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== ADVISOR_STEERING_ENTRY) continue;
		if (isRecord(entry.data) && typeof entry.data.text === "string") steering = entry.data.text;
	}
	return { steering };
}

export function advisorAgyCompatible(version: string): boolean | undefined {
	const match = /(?:^|\D)(\d+)\.(\d+)\.(\d+)(?:\D|$)/.exec(version);
	if (!match) return undefined;
	const installed = match.slice(1, 4).map(Number);
	const minimum = [1, 1, 15];
	for (let index = 0; index < minimum.length; index++) {
		if (installed[index]! !== minimum[index]!) return installed[index]! > minimum[index]!;
	}
	return true;
}

// Raw durable advisor steering text, undefined when there is no file. Rejects non-regular files and
// files > 64 KB before read.
export async function readAdvisorSteeringRaw(): Promise<string | undefined> {
	const file = advisorSteeringFile();
	let stats: Awaited<ReturnType<typeof stat>>;
	try {
		stats = await stat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${file}: ${errorMessage(error)}`);
	}
	if (!stats.isFile()) {
		throw new Error(`${file} is not a regular file. Edit or delete it directly.`);
	}
	if (stats.size > MAX_ADVISOR_STEERING_FILE_BYTES) {
		throw new Error(`${file} is larger than 64 KB. Edit or delete it directly.`);
	}
	try {
		const bytes = await readFile(file);
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${file}: ${errorMessage(error)}`);
	}
}

// Durable steering for the advisor tool: "" when absent or blank. Re-read on every consultation.
// An oversize or unreadable file throws an actionable message for the executor agent before spawn.
export async function readAdvisorSteering(): Promise<string> {
	const file = advisorSteeringFile();
	const text = ((await readAdvisorSteeringRaw()) ?? "").trim();
	if (text.length > MAX_ADVISOR_STEERING_CHARS) {
		throw new Error(
			`Bro advisor steering file ${file} is ${text.length.toLocaleString("en-US")} characters (keep under ${MAX_ADVISOR_STEERING_CHARS.toLocaleString("en-US")}). Tell the human to edit or delete it; retrying won't help.`
		);
	}
	return text;
}

type AdvisorMessageLike = { role?: unknown; content?: unknown; toolName?: unknown; toolCallId?: unknown; isError?: unknown };

function advisorQuoted(text: string): string {
	return JSON.stringify(text);
}

export const MAX_ADVISOR_SNAPSHOT_CHARS = 120_000;
const RECENT_PROTECTED_ENTRIES = 4;

type SnapshotPart =
	| { kind: "text"; text: string; clipped?: { head: string; tail: string; omitted: number } }
	| { kind: "raw"; text: string };

type SnapshotEntry = {
	kind: "user" | "assistant" | "toolResult" | "bashExecution" | "compaction" | "branch_summary" | "custom_message";
	header: string;
	parts: SnapshotPart[];
	isError?: boolean;
	compacted?: boolean;
};

export function isPiAdvisorToolCall(name: string): boolean {
	return name === ADVISOR_TOOL_NAME;
}

export function isAgyAdvisorToolCall(name: string, args: unknown): boolean {
	if (name === ADVISOR_TOOL_NAME || /(?:^|[:/_])bro_advisor$/.test(name)) return true;
	if (name === "call_mcp_tool" && isRecord(args)) {
		const toolName = typeof args.ToolName === "string" ? args.ToolName : "";
		if (toolName === ADVISOR_TOOL_NAME || /(?:^|[:/_])bro_advisor$/.test(toolName)) return true;
	}
	return false;
}

function advisorContentParts(
	content: unknown,
	resolvedToolCallIds: ReadonlySet<string>,
	isSelfToolCall: (name: string, args: unknown) => boolean,
): SnapshotPart[] {
	if (typeof content === "string") {
		const text = content.trim();
		return text ? [{ kind: "text", text }] : [];
	}
	if (!Array.isArray(content)) return [];
	const parts: SnapshotPart[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const type = (part as { type?: string }).type;
		if (type === "text" && typeof (part as { text?: unknown }).text === "string") {
			const text = (part as { text: string }).text.trim();
			if (text) parts.push({ kind: "text", text });
		} else if (type === "image") {
			parts.push({ kind: "raw", text: "[image omitted]" });
		} else if (type === "thinking") {
			parts.push({ kind: "raw", text: "[reasoning omitted]" });
		} else if (type === "toolCall") {
			const call = part as { id?: unknown; name?: unknown; arguments?: unknown };
			const id = typeof call.id === "string" ? call.id : undefined;
			const name = typeof call.name === "string" ? call.name : "(unknown)";
			if (isSelfToolCall(name, call.arguments) && (!id || !resolvedToolCallIds.has(id))) continue;
			parts.push({ kind: "raw", text: `[tool call${id ? ` #${id}` : ""}] ${name}(${JSON.stringify(call.arguments ?? {})})` });
		}
	}
	return parts;
}

function safeSliceStart(text: string, len: number): string {
	if (len <= 0) return "";
	if (len >= text.length) return text;
	const code = text.charCodeAt(len - 1);
	return code >= 0xd800 && code <= 0xdbff ? text.slice(0, len - 1) : text.slice(0, len);
}

function safeSliceEnd(text: string, len: number): string {
	if (len <= 0) return "";
	if (len >= text.length) return text;
	const start = text.length - len;
	const code = text.charCodeAt(start);
	return code >= 0xdc00 && code <= 0xdfff ? text.slice(start + 1) : text.slice(start);
}

function renderSnapshotPart(part: SnapshotPart): string {
	if (part.kind === "raw") return part.text;
	if (!part.clipped) return advisorQuoted(part.text);
	const { head, tail, omitted } = part.clipped;
	const marker = `[omitted ${omitted} chars — inspect source if needed]`;
	if (!head && !tail) return marker;
	if (!tail) return `${advisorQuoted(head)}\n${marker}`;
	if (!head) return `${marker}\n${advisorQuoted(tail)}`;
	return `${advisorQuoted(head)}\n${marker}\n${advisorQuoted(tail)}`;
}

function renderSnapshotEntry(entry: SnapshotEntry): string {
	if (!entry.parts.length) return entry.header;
	return `${entry.header}\n${entry.parts.map(renderSnapshotPart).join("\n")}`;
}

function clipTextPart(part: Extract<SnapshotPart, { kind: "text" }>, headChars: number, tailChars: number): boolean {
	const currentLen = renderSnapshotPart(part).length;
	const raw = part.text;
	const head = safeSliceStart(raw, headChars);
	const tail = safeSliceEnd(raw, tailChars);
	const omitted = raw.length - head.length - tail.length;
	if (omitted <= 0) return false;
	const next: Extract<SnapshotPart, { kind: "text" }> = { kind: "text", text: raw, clipped: { head, tail, omitted } };
	if (renderSnapshotPart(next).length >= currentLen) return false;
	part.clipped = next.clipped;
	return true;
}

function clipRawPart(part: Extract<SnapshotPart, { kind: "raw" }>, maxPartLen: number): boolean {
	const raw = part.text;
	if (raw.length <= maxPartLen) return false;
	const budget = Math.max(0, maxPartLen);
	if (budget <= 64) {
		const sliced = safeSliceStart(raw, budget);
		if (sliced.length >= raw.length) return false;
		part.text = sliced;
		return true;
	}
	const markerFor = (omitted: number) => ` … [omitted ${omitted} chars — inspect source if needed] … `;
	const maxMarkerLen = markerFor(raw.length).length;
	if (budget <= maxMarkerLen + 16) {
		const sliced = `${safeSliceStart(raw, Math.max(0, budget - 1))}…`;
		if (sliced.length >= raw.length) return false;
		part.text = sliced;
		return true;
	}
	const textBudget = budget - maxMarkerLen;
	const head = safeSliceStart(raw, Math.floor(textBudget * 0.65));
	const tail = safeSliceEnd(raw, Math.max(0, textBudget - head.length));
	const omitted = raw.length - head.length - tail.length;
	if (omitted <= 0) return false;
	const next = `${head}${markerFor(omitted)}${tail}`;
	if (next.length > budget || next.length >= raw.length) return false;
	part.text = next;
	return true;
}

function renderAdvisorMessageEntry(
	message: AdvisorMessageLike,
	resolvedToolCallIds: ReadonlySet<string>,
	isSelfToolCall: (name: string, args: unknown) => boolean,
): SnapshotEntry | undefined {
	if (message.role === "user") {
		const parts = advisorContentParts(message.content, resolvedToolCallIds, isSelfToolCall);
		return parts.length ? { kind: "user", header: "## user", parts } : undefined;
	}
	if (message.role === "assistant") {
		const parts = advisorContentParts(message.content, resolvedToolCallIds, isSelfToolCall);
		return parts.length ? { kind: "assistant", header: "## assistant", parts } : undefined;
	}
	if (message.role === "toolResult") {
		const name = typeof message.toolName === "string" ? message.toolName : "(unknown)";
		const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		const header = `## tool result${id ? ` [#${id}]` : ""}: ${name}${message.isError ? " · error" : ""}`;
		const parts = advisorContentParts(message.content, resolvedToolCallIds, isSelfToolCall);
		return { kind: "toolResult", header, parts, isError: Boolean(message.isError) };
	}
	if (message.role === "bashExecution") {
		const [converted] = convertToLlm([message as Record<string, unknown>]);
		if (!converted) return undefined;
		const parts = advisorContentParts(converted.content, resolvedToolCallIds, isSelfToolCall);
		return parts.length ? { kind: "bashExecution", header: "## bash execution", parts } : undefined;
	}
	return undefined;
}

function assembleSnapshot(systemSection: string, toolsSection: string, conversationSection: string): string {
	return `## Executor's system instructions\n\n${systemSection}\n\n## Executor's active tools\n\n${toolsSection}\n\n## Conversation so far (message text is quoted as JSON strings; includes tool calls and results, correlated by call id; image and reasoning content is noted but omitted; the still-pending advisor call for this very consultation is omitted)\n\n${conversationSection}`;
}

export type AdvisorSnapshotResult = {
	text: string;
	hadCompaction: boolean;
	compactionSummaryPreserved: boolean;
	broTruncated: boolean;
	compactedMetadata: boolean;
	rawChars: number;
	compactedEntries: number;
	omittedEntries: number;
};

export type AdvisorSnapshotInput = {
	systemPrompt?: string;
	systemPromptUnavailableLabel?: string;
	tools?: readonly { name: string; description: string }[];
	toolsUnavailableLabel?: string;
	entries: readonly Record<string, unknown>[];
	isSelfToolCall?: (name: string, args: unknown) => boolean;
	maxChars?: number;
};

export function buildAdvisorSnapshotFromInput(input: AdvisorSnapshotInput): AdvisorSnapshotResult {
	const maxChars = input.maxChars ?? MAX_ADVISOR_SNAPSHOT_CHARS;
	const isSelfToolCall = input.isSelfToolCall ?? isPiAdvisorToolCall;
	const rawSystemPrompt = (input.systemPrompt ?? "").trim();
	const fullSystemSection = input.systemPromptUnavailableLabel
		? input.systemPromptUnavailableLabel
		: rawSystemPrompt
			? advisorQuoted(rawSystemPrompt)
			: "(none)";

	const tools = [...(input.tools ?? [])].sort((a, b) => a.name.localeCompare(b.name));
	const fullToolsSection = input.toolsUnavailableLabel
		? input.toolsUnavailableLabel
		: tools.length
			? tools.map((tool) => `- ${tool.name}: ${tool.description.replace(/\s+/g, " ").trim()}`).join("\n")
			: "(none)";

	const resolvedToolCallIds = new Set<string>();
	for (const entry of input.entries) {
		if (entry.type !== "message") continue;
		const message = entry.message as AdvisorMessageLike;
		if (message.role === "toolResult" && typeof message.toolCallId === "string") resolvedToolCallIds.add(message.toolCallId);
	}

	const items: SnapshotEntry[] = [];
	let hadCompaction = false;
	for (const entry of input.entries) {
		if (entry.type === "message") {
			const rendered = renderAdvisorMessageEntry(entry.message as AdvisorMessageLike, resolvedToolCallIds, isSelfToolCall);
			if (rendered) items.push(rendered);
		} else if (entry.type === "compaction") {
			hadCompaction = true;
			items.push({ kind: "compaction", header: "## compacted earlier context", parts: [{ kind: "text", text: String(entry.summary ?? "") }] });
		} else if (entry.type === "branch_summary") {
			items.push({ kind: "branch_summary", header: "## abandoned branch summary", parts: [{ kind: "text", text: String(entry.summary ?? "") }] });
		} else if (entry.type === "custom_message") {
			const parts = advisorContentParts(entry.content, resolvedToolCallIds, isSelfToolCall);
			if (parts.length) items.push({ kind: "custom_message", header: `## extension message: ${String(entry.customType ?? "")}`, parts });
		}
	}

	const renderedEntries = items.map(renderSnapshotEntry);
	const fullConversation = renderedEntries.length ? renderedEntries.join("\n\n") : "(no conversation content captured)";
	const fullText = assembleSnapshot(fullSystemSection, fullToolsSection, fullConversation);
	const rawChars = fullText.length;

	if (rawChars <= maxChars) {
		return {
			text: fullText,
			hadCompaction,
			compactionSummaryPreserved: hadCompaction,
			broTruncated: false,
			compactedMetadata: false,
			rawChars,
			compactedEntries: 0,
			omittedEntries: 0,
		};
	}

	let systemSection = fullSystemSection;
	let toolsSection = fullToolsSection;
	let compactedMetadata = false;
	const baseOverhead = assembleSnapshot("", "", "").length;
	const lengths = renderedEntries.map((r) => r.length);
	let convChars = lengths.length ? lengths.reduce((sum, l) => sum + l, 0) + (lengths.length - 1) * 2 : "(no conversation content captured)".length;
	const totalChars = () => baseOverhead + systemSection.length + toolsSection.length + convChars;

	const updateEntryLen = (index: number) => {
		const nextLen = renderSnapshotEntry(items[index]!).length;
		convChars += nextLen - lengths[index]!;
		lengths[index] = nextLen;
	};

	const compactEntryText = (index: number, minLen: number, head: number, tail: number) => {
		const entry = items[index]!;
		let changed = false;
		for (const part of entry.parts) {
			if (renderSnapshotPart(part).length <= minLen) continue;
			if (part.kind === "text") {
				if (clipTextPart(part, head, tail)) changed = true;
			} else if (clipRawPart(part, head + tail)) {
				changed = true;
			}
		}
		if (changed) {
			entry.compacted = true;
			updateEntryLen(index);
		}
	};

	const protectedStart = Math.max(0, items.length - RECENT_PROTECTED_ENTRIES);

	for (let i = 0; i < protectedStart && totalChars() > maxChars; i++) {
		const entry = items[i]!;
		if (entry.kind !== "toolResult") continue;
		const minLen = entry.isError ? 1_600 : 1_000;
		compactEntryText(i, minLen, 500, 300);
	}

	for (let i = 0; i < protectedStart && totalChars() > maxChars; i++) {
		const entry = items[i]!;
		if (entry.kind === "compaction" || entry.kind === "branch_summary" || entry.kind === "toolResult") continue;
		compactEntryText(i, 1_800, 700, 500);
	}

	for (let i = protectedStart; i < items.length && totalChars() > maxChars; i++) {
		const entry = items[i]!;
		if (entry.kind === "compaction" || entry.kind === "branch_summary") continue;
		compactEntryText(i, 2_400, 1_000, 700);
	}

	if (totalChars() > maxChars) {
		const sysBudget = Math.max(400, Math.min(24_000, Math.floor(maxChars * 0.2)));
		if (systemSection.length > sysBudget && rawSystemPrompt) {
			const part: Extract<SnapshotPart, { kind: "text" }> = { kind: "text", text: rawSystemPrompt };
			const innerBudget = Math.max(120, Math.floor(sysBudget * 0.7));
			if (clipTextPart(part, Math.floor(innerBudget * 0.65), Math.floor(innerBudget * 0.3))) {
				systemSection = renderSnapshotPart(part);
				compactedMetadata = true;
			}
		}
	}
	if (totalChars() > maxChars && tools.length) {
		const toolsBudget = Math.max(300, Math.min(24_000, Math.floor(maxChars * 0.2)));
		if (toolsSection.length > toolsBudget) {
			const shortLines = tools.map((tool) => {
				const desc = tool.description.replace(/\s+/g, " ").trim();
				return `- ${tool.name}: ${desc.length > 120 ? `${desc.slice(0, 119).trimEnd()}…` : desc}`;
			});
			let candidate = shortLines.join("\n");
			if (candidate.length > toolsBudget) {
				const kept: string[] = [];
				let used = 0;
				const suffixReserve = 48;
				for (const tool of tools) {
					const line = `- ${tool.name}`;
					if (used + line.length + 1 > toolsBudget - suffixReserve) break;
					kept.push(line);
					used += line.length + 1;
				}
				const hidden = tools.length - kept.length;
				candidate = hidden > 0
					? `${kept.join("\n")}${kept.length ? "\n" : ""}[${hidden} more active tool${hidden === 1 ? "" : "s"} omitted for snapshot budget]`
					: kept.join("\n");
			}
			if (candidate.length < toolsSection.length) {
				toolsSection = candidate;
				compactedMetadata = true;
			}
		}
	}

	let keptIndices = items.map((_, i) => i);
	let omittedEntries = 0;
	let cutPosition = 0;
	if (totalChars() > maxChars && items.length > 1) {
		const pinned = new Set<number>();
		const firstUser = items.findIndex((e) => e.kind === "user");
		if (firstUser >= 0) pinned.add(firstUser);
		let lastCompaction = -1;
		for (let i = items.length - 1; i >= 0; i--) {
			if (items[i]!.kind === "compaction") { lastCompaction = i; break; }
		}
		if (lastCompaction >= 0) pinned.add(lastCompaction);
		pinned.add(items.length - 1);

		const dropOrder: number[] = [];
		for (let i = 0; i < items.length; i++) {
			if (!pinned.has(i)) dropOrder.push(i);
		}
		for (let i = 0; i < items.length - 1; i++) {
			if (pinned.has(i)) dropOrder.push(i);
		}

		const dropped = new Set<number>();
		const noticeOverhead = 128;
		let remainingConv = convChars + noticeOverhead;
		const fixedOverhead = baseOverhead + systemSection.length + toolsSection.length;
		for (const idx of dropOrder) {
			if (fixedOverhead + remainingConv <= maxChars) break;
			if (items.length - dropped.size <= 1) break;
			dropped.add(idx);
			remainingConv -= lengths[idx]! + 2;
		}
		omittedEntries = dropped.size;
		if (omittedEntries > 0) {
			keptIndices = [];
			cutPosition = -1;
			for (let i = 0; i < items.length; i++) {
				if (dropped.has(i)) {
					if (cutPosition === -1) cutPosition = keptIndices.length;
				} else {
					keptIndices.push(i);
				}
			}
		}
	}

	const buildFinal = (): string => {
		const blocks = keptIndices.map((i) => renderSnapshotEntry(items[i]!));
		if (omittedEntries > 0) {
			const notice = `## [Bro compacted snapshot: omitted ${omittedEntries} earlier entr${omittedEntries === 1 ? "y" : "ies"}; some earlier context may not appear]`;
			const pos = cutPosition >= 0 && cutPosition <= blocks.length ? cutPosition : 0;
			blocks.splice(pos, 0, notice);
		}
		return assembleSnapshot(systemSection, toolsSection, blocks.length ? blocks.join("\n\n") : "(no conversation content captured)");
	};

	let candidate = buildFinal();

	if (candidate.length > maxChars) {
		const partRefs: Array<{ entryIdx: number; part: SnapshotPart }> = [];
		for (const idx of keptIndices) {
			for (const part of items[idx]!.parts) partRefs.push({ entryIdx: idx, part });
		}
		partRefs.sort((a, b) => renderSnapshotPart(b.part).length - renderSnapshotPart(a.part).length);
		for (const ref of partRefs) {
			if (candidate.length <= maxChars) break;
			const excess = candidate.length - maxChars;
			const curLen = renderSnapshotPart(ref.part).length;
			const changed = ref.part.kind === "text"
				? (() => {
					const target = Math.max(40, Math.floor((curLen - excess - 64) * 0.7));
					return clipTextPart(ref.part, Math.floor(target * 0.6), Math.floor(target * 0.35));
				})()
				: clipRawPart(ref.part, Math.max(40, curLen - excess - 16));
			if (changed) {
				items[ref.entryIdx]!.compacted = true;
				candidate = buildFinal();
			}
		}
	}
	if (candidate.length > maxChars) {
		const excess = candidate.length - maxChars;
		if (toolsSection.length > 64) {
			toolsSection = `${safeSliceStart(toolsSection, Math.max(24, toolsSection.length - excess - 32))}… [tools truncated]`;
			compactedMetadata = true;
			candidate = buildFinal();
		}
		if (candidate.length > maxChars && systemSection.length > 64) {
			systemSection = `${advisorQuoted(safeSliceStart(rawSystemPrompt, Math.max(24, Math.floor((systemSection.length - (candidate.length - maxChars) - 48) * 0.7))))}\n[system prompt truncated]`;
			compactedMetadata = true;
			candidate = buildFinal();
		}
	}
	if (candidate.length > maxChars) {
		const marker = "\n[snapshot truncated to budget]";
		candidate = maxChars > marker.length
			? `${safeSliceStart(candidate, maxChars - marker.length)}${marker}`
			: safeSliceStart(candidate, maxChars);
	}

	const keptSet = new Set(keptIndices);
	const compactedEntries = keptIndices.filter((i) => items[i]!.compacted).length;
	const compactionSummaryPreserved = hadCompaction && keptIndices.some((i) => items[i]!.kind === "compaction");
	return {
		text: candidate,
		hadCompaction,
		compactionSummaryPreserved,
		broTruncated: true,
		compactedMetadata,
		rawChars,
		compactedEntries,
		omittedEntries: omittedEntries + (items.length - keptSet.size - omittedEntries),
	};
}

const MAX_ADVISOR_ACTIVITY_LINES = 4;
const ADVISOR_ACTIVITY_PREVIEW_CHARS = 100;

export function advisorActivityPreview(label: string): string {
	return label.length > ADVISOR_ACTIVITY_PREVIEW_CHARS ? `${label.slice(0, ADVISOR_ACTIVITY_PREVIEW_CHARS).trimEnd()}…` : label;
}

export type AdvisorActivityCallback = (label: string, timestamp: number) => void;
export type AdvisorPreflightCallback = (info: { durationMs: number; cached: boolean }) => void;

export class TerminalConsultError extends Error {
	readonly status: "failure" | "cancelled" | "timeout";
	constructor(status: "failure" | "cancelled" | "timeout", message: string) {
		super(message);
		this.status = status;
	}
}

export async function runAdvisorConsultation(
	prompt: string,
	selection: BackendSelection,
	cwd: string,
	signal: AbortSignal,
	killEscalationMs = 5_000,
	onActivity?: AdvisorActivityCallback,
	deadlineMs?: number,
	onPreflight?: AdvisorPreflightCallback,
): Promise<string> {
	const outcome = await executeBackend(
		{ feature: "advisor", prompt, access: "workspace-full", cwd },
		selection,
		signal,
		onActivity || onPreflight
			? (progress) => {
					if (progress.kind === "activity") onActivity?.(progress.label, progress.timestamp);
					else if (progress.kind === "preflight") onPreflight?.({ durationMs: progress.durationMs, cached: progress.cached });
				}
			: undefined,
		{ killEscalationMs, deadlineMs },
	);
	if (outcome.status === "success") return outcome.text;
	throw new TerminalConsultError(outcome.status, outcome.message);
}

export type AdvisorConsult = (
	prompt: string,
	selection: BackendSelection,
	cwd: string,
	signal: AbortSignal,
	killEscalationMs?: number,
	onActivity?: AdvisorActivityCallback,
	deadlineMs?: number,
	onPreflight?: AdvisorPreflightCallback,
) => Promise<string>;
export type AdvisorToolDetails = {
	status: "investigating" | "done";
	elapsedMs: number;
	backend?: BackendName;
	model?: string;
	effort?: string;
	durationMs?: number;
	snapshotMs?: number;
	preflightMs?: number;
	preflightCached?: boolean;
	firstActivityMs?: number;
	cwd?: string;
	steeringIncluded?: boolean;
	steeringSources?: { durable: boolean; session: boolean };
	snapshotChars?: number;
	rawSnapshotChars?: number;
	broTruncated?: boolean;
	compactedEntries?: number;
	omittedEntries?: number;
	omissions?: string;
	activity?: string[];
	lastActivityAt?: number;
	activityCount?: number;
};
export type AdvisorProgressCallback = (details: AdvisorToolDetails) => void;
export type AdvisorRunResult = {
	advice: string;
	durationMs: number;
	activityCount: number;
	firstActivityMs?: number;
	preflightMs?: number;
	preflightCached?: boolean;
};

const ADVISOR_ACTIVITY_THROTTLE_MS = 250;

export async function runAdvisor(
	prompt: string,
	selection: BackendSelection,
	cwd: string,
	signal: AbortSignal,
	consult: AdvisorConsult = runAdvisorConsultation,
	onProgress?: AdvisorProgressCallback,
	progressIntervalMs = 1_000,
	activityThrottleMs = ADVISOR_ACTIVITY_THROTTLE_MS,
): Promise<AdvisorRunResult> {
	if (signal.aborted) throw new Error("Canceled.");
	const startedAt = Date.now();
	const activity: string[] = [];
	let totalActivityCount = 0;
	let lastActivityAt: number | undefined;
	let firstActivityMs: number | undefined;
	let preflightMs: number | undefined;
	let preflightCached: boolean | undefined;
	let lastActivityEmitAt = 0;
	let pendingActivityTimer: ReturnType<typeof setTimeout> | undefined;

	const running = (): AdvisorToolDetails => ({
		status: "investigating",
		elapsedMs: Date.now() - startedAt,
		activity: [...activity],
		lastActivityAt,
		activityCount: totalActivityCount,
		...(firstActivityMs !== undefined ? { firstActivityMs } : {}),
		...(preflightMs !== undefined ? { preflightMs, preflightCached } : {}),
	});
	const emitRunning = () => onProgress?.(running());
	emitRunning();
	const progressTimer = onProgress ? setInterval(emitRunning, progressIntervalMs) : undefined;
	progressTimer?.unref();

	const stopActivityThrottle = () => {
		if (pendingActivityTimer) {
			clearTimeout(pendingActivityTimer);
			pendingActivityTimer = undefined;
		}
	};
	const onActivity: AdvisorActivityCallback = (label, timestamp) => {
		const normalized = label.replace(/\s+/g, " ").trim();
		if (!normalized) return;
		if (firstActivityMs === undefined) firstActivityMs = Math.max(0, timestamp - startedAt);
		activity.push(normalized);
		if (activity.length > MAX_ADVISOR_ACTIVITY_LINES) activity.splice(0, activity.length - MAX_ADVISOR_ACTIVITY_LINES);
		totalActivityCount += 1;
		lastActivityAt = timestamp;
		if (!onProgress) return;
		const elapsed = Date.now() - lastActivityEmitAt;
		if (elapsed >= activityThrottleMs) {
			lastActivityEmitAt = Date.now();
			emitRunning();
			return;
		}
		if (!pendingActivityTimer) {
			pendingActivityTimer = setTimeout(() => {
				pendingActivityTimer = undefined;
				lastActivityEmitAt = Date.now();
				emitRunning();
			}, activityThrottleMs - elapsed);
			pendingActivityTimer.unref?.();
		}
	};
	const onPreflight: AdvisorPreflightCallback = (info) => {
		preflightMs = info.durationMs;
		preflightCached = info.cached;
	};

	try {
		const advice = await consult(prompt, selection, cwd, signal, undefined, onActivity, undefined, onPreflight);
		return {
			advice,
			durationMs: Date.now() - startedAt,
			activityCount: totalActivityCount,
			...(firstActivityMs !== undefined ? { firstActivityMs } : {}),
			...(preflightMs !== undefined ? { preflightMs, preflightCached } : {}),
		};
	} finally {
		if (progressTimer) clearInterval(progressTimer);
		stopActivityThrottle();
	}
}

export function advisorAttemptLabel(details: AdvisorToolDetails): string {
	if (details.status === "done") {
		return `Bro advisor · ${details.model ?? "unknown model"} · ${Math.ceil((details.durationMs ?? details.elapsedMs) / 1_000)}s`;
	}
	const latest = details.activity?.at(-1);
	const backendLabel = details.backend === "claude" ? "Claude" : details.backend === "codex" ? "Codex" : details.backend === "pi" ? "Pi" : "Agy";
	const activityLabel = latest
		? `last reported: ${advisorActivityPreview(latest)} (${Math.max(0, Math.floor((Date.now() - (details.lastActivityAt ?? Date.now())) / 1_000))}s ago)`
		: `awaiting first activity from ${backendLabel}`;
	return `Bro advisor · running · ${Math.floor(details.elapsedMs / 1_000)}s · ${activityLabel}`;
}
