import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { convertToLlm, getAgentDir, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { execute as executeBackend, setPiHostContext, type BackendSelection } from "./backend.ts";
import { MAX_ADVISOR_STEERING_CHARS, buildAdvisorPrompt } from "./prompt.ts";
import { type BackendName, readSettings, selectionForCapability } from "./settings.ts";
import { errorMessage, isRecord } from "./util.ts";

// The steering brief is stored as a session `custom` entry — extension state that never
// participates in LLM context (see docs/plans/2026-09-19-bro-advisor-design.md). Writes go
// through pi.appendEntry(); ctx.sessionManager is read-only and has no append methods.
//
// bro_advisor has no on/off activation state: it is registered once at extension load like any
// other tool and never gated via pi.setActiveTools(). Whether the executor can call it is purely a
// function of this host's own tool restrictions (pi.getAllTools() / pi.getActiveTools()), which
// this code only ever reads, never overrides. A session may still carry historical
// "bro-advisor-active" entries from before this simplification; they are silently ignored.
export const ADVISOR_STEERING_ENTRY = "bro-advisor-steering";
export const ADVISOR_TOOL_NAME = "bro_advisor";
// setStatus() key for mirroring live advisor progress to the footer/status bar -- see the execute()
// handler below for why this fallback surface exists alongside onUpdate's tool-card renderResult.
export const ADVISOR_STATUS_BAR_KEY = "bro-advisor";
export const ADVISOR_COMPATIBILITY = "Pi >=1.3.0; Agy >=1.1.15";
export const ADVISOR_STEERING_FILE = join(getAgentDir(), "bro-advisor.md");
const MAX_ADVISOR_STEERING_FILE_BYTES = 64 * 1024;

export type AdvisorState = { steering: string };

// getBranch() walks root-to-leaf (see latestAssistant above for the same convention), so a forward
// scan taking the last match of ADVISOR_STEERING_ENTRY resolves "latest wins". Forking clones the
// branch's entries into a new session file, so this same resolution gives fork inheritance and
// independent post-fork edits for free, with no special-case fork logic.
export function resolveAdvisorState(branch: readonly SessionEntry[]): AdvisorState {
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
	let stats: Awaited<ReturnType<typeof stat>>;
	try {
		stats = await stat(ADVISOR_STEERING_FILE);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${ADVISOR_STEERING_FILE}: ${errorMessage(error)}`);
	}
	if (!stats.isFile()) {
		throw new Error(`${ADVISOR_STEERING_FILE} is not a regular file. Edit or delete it directly.`);
	}
	if (stats.size > MAX_ADVISOR_STEERING_FILE_BYTES) {
		throw new Error(`${ADVISOR_STEERING_FILE} is larger than 64 KB. Edit or delete it directly.`);
	}
	try {
		const bytes = await readFile(ADVISOR_STEERING_FILE);
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${ADVISOR_STEERING_FILE}: ${errorMessage(error)}`);
	}
}

// Durable steering for the advisor tool: "" when absent or blank. Re-read on every consultation.
// An oversize or unreadable file throws an actionable message for the executor agent before spawn.
export async function readAdvisorSteering(): Promise<string> {
	const text = ((await readAdvisorSteeringRaw()) ?? "").trim();
	if (text.length > MAX_ADVISOR_STEERING_CHARS) {
		throw new Error(
			`Bro advisor steering file ${ADVISOR_STEERING_FILE} is ${text.length.toLocaleString("en-US")} characters (keep under ${MAX_ADVISOR_STEERING_CHARS.toLocaleString("en-US")}). Tell the human to edit or delete it; retrying won't help.`
		);
	}
	return text;
}

// Harness-neutral advisor context snapshot: plain role/text/tool-name+args/tool-result-text, not
// Pi's internal message objects serialized as-is, so the shape isn't a Pi-specific contract. Every
// piece of free-text message content is JSON-quoted (the same "quote the source as data" convention
// SOURCE_GUARD/buildShowPrompt/buildBtwPrompt already use in prompt.ts) rather than pasted in raw
// after a bare "## role" heading: unquoted text under a heading would let pasted text or tool output
// forge a fake "## user"/"## assistant" section that looks like a real turn boundary. See
// docs/plans/2026-09-19-bro-advisor-design.md, "Context snapshot".
type AdvisorMessageLike = { role?: unknown; content?: unknown; toolName?: unknown; toolCallId?: unknown; isError?: unknown };

// Parameter element type of Pi's own AgentMessage → LLM converter (core/messages.ts), reused below
// instead of redeclaring BashExecutionMessage's shape (it isn't exported from the package root).
type AdvisorAgentMessage = Parameters<typeof convertToLlm>[0][number];

function advisorQuoted(text: string): string {
	return JSON.stringify(text);
}

// Hard character budget for the serialized context snapshot. Sessions under this limit pass through
// untouched; oversized sessions are deterministically compacted (older tool outputs first, then
// older turns, then oversized recent bodies, then metadata, then middle turns) so massive
// transcripts cannot stall or silently truncate the executor's question.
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

// `resolvedToolCallIds` lets a still-pending bro_advisor call (the one currently in flight for this
// very consultation, which by definition has no result yet) be dropped instead of rendered as an
// orphaned, unresolved call — a past, completed bro_advisor call is unaffected and renders normally.
function advisorContentParts(content: unknown, resolvedToolCallIds: ReadonlySet<string>): SnapshotPart[] {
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
			if (name === ADVISOR_TOOL_NAME && (!id || !resolvedToolCallIds.has(id))) continue;
			parts.push({ kind: "raw", text: `[tool call${id ? ` #${id}` : ""}] ${name}(${JSON.stringify(call.arguments ?? {})})` });
		}
	}
	return parts;
}

// Safe UTF-16 boundary slicing so we never split a surrogate pair.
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

// Renders a content part while keeping every quoted text block 100% valid JSON and placing Bro's
// omission marker *outside* JSON quotes so it can never be confused with source text.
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

function renderAdvisorMessageEntry(message: AdvisorMessageLike, resolvedToolCallIds: ReadonlySet<string>): SnapshotEntry | undefined {
	if (message.role === "user") {
		const parts = advisorContentParts(message.content, resolvedToolCallIds);
		return parts.length ? { kind: "user", header: "## user", parts } : undefined;
	}
	if (message.role === "assistant") {
		const parts = advisorContentParts(message.content, resolvedToolCallIds);
		return parts.length ? { kind: "assistant", header: "## assistant", parts } : undefined;
	}
	if (message.role === "toolResult") {
		const name = typeof message.toolName === "string" ? message.toolName : "(unknown)";
		const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
		const header = `## tool result${id ? ` [#${id}]` : ""}: ${name}${message.isError ? " · error" : ""}`;
		const parts = advisorContentParts(message.content, resolvedToolCallIds);
		return { kind: "toolResult", header, parts, isError: Boolean(message.isError) };
	}
	if (message.role === "bashExecution") {
		const [converted] = convertToLlm([message as AdvisorAgentMessage]);
		if (!converted) return undefined;
		const parts = advisorContentParts(converted.content, resolvedToolCallIds);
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

export function buildAdvisorSnapshot(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	maxChars = MAX_ADVISOR_SNAPSHOT_CHARS,
): AdvisorSnapshotResult {
	const rawSystemPrompt = ctx.getSystemPrompt().trim();
	const fullSystemSection = rawSystemPrompt ? advisorQuoted(rawSystemPrompt) : "(none)";

	const activeToolNames = new Set(pi.getActiveTools().filter((name) => name !== ADVISOR_TOOL_NAME));
	const tools = pi.getAllTools().filter((tool) => activeToolNames.has(tool.name)).sort((a, b) => a.name.localeCompare(b.name));
	const fullToolsSection = tools.length
		? tools.map((tool) => `- ${tool.name}: ${tool.description.replace(/\s+/g, " ").trim()}`).join("\n")
		: "(none)";

	const entries = ctx.sessionManager.buildContextEntries();
	const resolvedToolCallIds = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const message = entry.message as AdvisorMessageLike;
		if (message.role === "toolResult" && typeof message.toolCallId === "string") resolvedToolCallIds.add(message.toolCallId);
	}

	const items: SnapshotEntry[] = [];
	// Tracked from the actual entry type, not a substring search over the rendered snapshot text.
	let hadCompaction = false;
	for (const entry of entries) {
		if (entry.type === "message") {
			const rendered = renderAdvisorMessageEntry(entry.message as AdvisorMessageLike, resolvedToolCallIds);
			if (rendered) items.push(rendered);
		} else if (entry.type === "compaction") {
			hadCompaction = true;
			items.push({ kind: "compaction", header: "## compacted earlier context", parts: [{ kind: "text", text: entry.summary }] });
		} else if (entry.type === "branch_summary") {
			items.push({ kind: "branch_summary", header: "## abandoned branch summary", parts: [{ kind: "text", text: entry.summary }] });
		} else if (entry.type === "custom_message") {
			const parts = advisorContentParts(entry.content, resolvedToolCallIds);
			if (parts.length) items.push({ kind: "custom_message", header: `## extension message: ${entry.customType}`, parts });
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

	// Track live serialized lengths incrementally so compaction is O(n) instead of quadratic.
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
			if (part.kind !== "text") continue;
			if (renderSnapshotPart(part).length <= minLen) continue;
			if (clipTextPart(part, head, tail)) changed = true;
		}
		if (changed) {
			entry.compacted = true;
			updateEntryLen(index);
		}
	};

	const protectedStart = Math.max(0, items.length - RECENT_PROTECTED_ENTRIES);

	// Pass 1: compact older oversized tool results first (stop as soon as under budget; keep short errors).
	for (let i = 0; i < protectedStart && totalChars() > maxChars; i++) {
		const entry = items[i]!;
		if (entry.kind !== "toolResult") continue;
		const minLen = entry.isError ? 1_600 : 1_000;
		compactEntryText(i, minLen, 500, 300);
	}

	// Pass 2: compact older oversized assistant/user/custom/bash text blocks (preserving [tool call #id] lines).
	for (let i = 0; i < protectedStart && totalChars() > maxChars; i++) {
		const entry = items[i]!;
		if (entry.kind === "compaction" || entry.kind === "branch_summary" || entry.kind === "toolResult") continue;
		compactEntryText(i, 1_800, 700, 500);
	}

	// Pass 3: compact oversized bodies inside the recent protected window BEFORE dropping any turns.
	for (let i = protectedStart; i < items.length && totalChars() > maxChars; i++) {
		const entry = items[i]!;
		if (entry.kind === "compaction" || entry.kind === "branch_summary") continue;
		compactEntryText(i, 2_400, 1_000, 700);
	}

	// Pass 4: compact system instructions and tool descriptions only if still over budget.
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
				// Aggregate cap: list tool names within budget + count of remaining tools.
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

	// Pass 5 (O(n) middle-out dropping): preserve the latest compaction summary, the first user
	// message (original task), and the newest turns; drop middle entries using precomputed lengths.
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

		// Drop order: unpinned middle entries (oldest first), then older pinned entries if still over budget.
		const dropOrder: number[] = [];
		for (let i = 0; i < items.length; i++) {
			if (!pinned.has(i)) dropOrder.push(i);
		}
		for (let i = 0; i < items.length - 1; i++) {
			if (pinned.has(i)) dropOrder.push(i);
		}

		const dropped = new Set<number>();
		const noticeOverhead = 128; // conservative reservation for the omission banner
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

	// Final strict cap guard: trim remaining oversized text parts (largest first) or metadata until <= maxChars.
	if (candidate.length > maxChars) {
		const textRefs: Array<{ entryIdx: number; part: Extract<SnapshotPart, { kind: "text" }> }> = [];
		for (const idx of keptIndices) {
			for (const part of items[idx]!.parts) {
				if (part.kind === "text") textRefs.push({ entryIdx: idx, part });
			}
		}
		textRefs.sort((a, b) => renderSnapshotPart(b.part).length - renderSnapshotPart(a.part).length);
		for (const ref of textRefs) {
			if (candidate.length <= maxChars) break;
			const excess = candidate.length - maxChars;
			const curLen = renderSnapshotPart(ref.part).length;
			const target = Math.max(40, Math.floor((curLen - excess - 64) * 0.7));
			if (clipTextPart(ref.part, Math.floor(target * 0.6), Math.floor(target * 0.35))) {
				items[ref.entryIdx]!.compacted = true;
				candidate = buildFinal();
			}
		}
	}
	if (candidate.length > maxChars) {
		// Last-resort hard trim on metadata if empty conversation + huge system/tools exceeded a tiny cap.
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

function advisorActivityPreview(label: string): string {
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

// Adapters own the transport and activity parsing; the consultation translates terminal outcomes into errors.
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
	// Real backend-reported activity for this consultation, bounded to the last 4 labels.
	activity?: string[];
	lastActivityAt?: number;
	// Total count of accepted activity events (tool calls AND user-facing text deltas -- "activity"
	// is the honest label, not "tool calls") observed across the consultation.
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

// Bursts of chunked NDJSON activity events are coalesced to this cadence so a fast stream of tool
// calls/text deltas doesn't flood onProgress; the 1s elapsed-time heartbeat below is unaffected and
// keeps ticking independently.
const ADVISOR_ACTIVITY_THROTTLE_MS = 250;

// `consult` is injectable so tests can swap in a fake process spawn instead of spawning real
// processes. Every consultation runs once against a fresh, standalone backend process — never
// resumed via --conversation and never automatically retried.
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
		// `totalActivityCount` is read directly here rather than from the last onProgress snapshot,
		// which may lag behind by up to `activityThrottleMs` -- the final count must be exact.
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
	// "last reported" + freshness, never a claim about what the backend is doing right now and never
	// "stalled" -- silence since lastActivityAt is not itself evidence of a stuck run.
	const activityLabel = latest
		? `last reported: ${advisorActivityPreview(latest)} (${Math.max(0, Math.floor((Date.now() - (details.lastActivityAt ?? Date.now())) / 1_000))}s ago)`
		: `awaiting first activity from ${backendLabel}`;
	return `Bro advisor · running · ${Math.floor(details.elapsedMs / 1_000)}s · ${activityLabel}`;
}

export function registerAdvisorTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ADVISOR_TOOL_NAME,
		label: "Bro advisor",
		description:
			"Consult a fresh, independent process of the configured advisor backend for a second opinion mid-task. It has real, unsandboxed tool access in the current workspace (read files, search, run commands) with permissions auto-approved, and is instructed to use the captured snapshot first, inspect the workspace only when needed, and leave edits to you — that is a behavioral instruction to the advisor, not an enforced restriction, so treat its findings as advice rather than a delegated implementation. No need to prepare a summary or evidence first: Bro automatically captures your system instructions, active tools, and the conversation so far, plus any human-set steering priorities, and sends them to the advisor.",
		promptSnippet: "Consult a fresh configured-backend process for a second opinion mid-task; it reviews the captured session snapshot, can inspect the workspace when needed, and returns advice",
		promptGuidelines: [
			"Use bro_advisor when the user asks for an independent opinion, or when one would likely settle real uncertainty or catch a costly mistake. Routine decisions do not require consultation.",
			"bro_advisor's question parameter is optional — Bro captures context automatically, so you do not need to prepare a summary or evidence before calling.",
			"Any human-set steering priorities are applied automatically by bro_advisor; you don't need to relay or repeat them.",
			"bro_advisor is instructed to only return advice and leave edits to you — that instruction is not enforced, so verify its findings yourself rather than treating them as a completed implementation.",
		],
		parameters: Type.Object({
			question: Type.Optional(
				Type.String({ description: "Optional question to focus the consultation on. Leave unset to ask for general advice on the current state." }),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const toolStartedAt = Date.now();
			// The in-process Pi backend needs the host registry; publish it before any consultation.
			setPiHostContext(ctx);
			const state = resolveAdvisorState(ctx.sessionManager.getBranch());
			const durableSteering = await readAdvisorSteering();
			const settings = await readSettings();
			const selection = selectionForCapability(settings, "advisor");
			const backend = selection.backend ?? "agy";
			const snapshotStartedAt = Date.now();
			const snapshot = buildAdvisorSnapshot(ctx, pi);
			const snapshotMs = Date.now() - snapshotStartedAt;
			const prompt = buildAdvisorPrompt({ durable: durableSteering, session: state.steering }, snapshot.text, params?.question);
			const hasDurable = Boolean(durableSteering.trim());
			const hasSession = Boolean(state.steering.trim());
			let lastProgress: AdvisorToolDetails = { status: "investigating", elapsedMs: 0, backend };
			try {
				const run = await runAdvisor(
					prompt,
					selection,
					ctx.cwd,
					signal ?? new AbortController().signal,
					undefined,
					(details) => {
						lastProgress = { ...details, backend };
						const label = advisorAttemptLabel(lastProgress);
						onUpdate?.({
							content: [{ type: "text", text: label }],
							details: lastProgress,
						});
						// A host's tool-card renderer may replace onUpdate's partial renderResult with its
						// own generic placeholder for the whole run (observed with pi-cc-extensions' default
						// mode, which hardcodes "Pending…" for every isPartial tool result unless the tool
						// is opted into its excludeRenderers list). The footer/status bar is a separate,
						// host-owned surface that no such tool-card override touches, so mirror progress
						// there too as a fallback the user can see regardless of that renderer choice.
						ctx.ui.setStatus(ADVISOR_STATUS_BAR_KEY, label);
					},
				);
				const totalDurationMs = Date.now() - toolStartedAt;
				const effort = selection.effort ?? "model default";
				const compactionNote = !snapshot.hadCompaction
					? "no Pi compaction summary present"
					: snapshot.compactionSummaryPreserved
						? "Pi compaction summaries replace earlier turns"
						: "Pi compaction summary was omitted for snapshot budget";
				const omissions = `image/reasoning bodies omitted when present; ${compactionNote}`;
				const details: AdvisorToolDetails = {
					...lastProgress,
					status: "done",
					backend,
					model: selection.model,
					effort,
					durationMs: totalDurationMs,
					snapshotMs,
					...(run.preflightMs !== undefined ? { preflightMs: run.preflightMs, preflightCached: run.preflightCached } : {}),
					...(run.firstActivityMs !== undefined ? { firstActivityMs: run.firstActivityMs } : {}),
					cwd: ctx.cwd,
					steeringIncluded: hasDurable || hasSession,
					steeringSources: { durable: hasDurable, session: hasSession },
					snapshotChars: snapshot.text.length,
					rawSnapshotChars: snapshot.rawChars,
					broTruncated: snapshot.broTruncated,
					compactedEntries: snapshot.compactedEntries,
					omittedEntries: snapshot.omittedEntries,
					omissions,
					// run.activityCount is the exact final total; lastProgress's may lag behind by up to
					// the activity throttle window.
					activityCount: run.activityCount,
				};
				// The backend qualifier appears only off Agy, keeping the Agy header concise.
				const header = `Bro advisor · ${backend === "agy" ? "" : `backend: ${backend} · `}model: ${selection.model} · effort: ${effort} · ${Math.ceil(totalDurationMs / 1_000)}s`;
				const steeringSummary = hasDurable && hasSession
					? "included (durable+session)"
					: hasDurable
						? "included (durable)"
						: hasSession
							? "included"
							: "none";
				const truncationParts: string[] = [];
				if (snapshot.compactedEntries > 0) truncationParts.push(`compacted ${snapshot.compactedEntries} entries`);
				if (snapshot.omittedEntries > 0) truncationParts.push(`omitted ${snapshot.omittedEntries} entries`);
				if (snapshot.compactedMetadata) truncationParts.push("shortened system/tools metadata");
				const truncationSummary = snapshot.broTruncated
					? `${truncationParts.join(", ") || "compacted"} (${snapshot.rawChars} → ${snapshot.text.length} chars)`
					: "none";
				const context = `Context · cwd: ${JSON.stringify(ctx.cwd)} · steering: ${steeringSummary} · snapshot: ${snapshot.text.length} chars · Bro truncation: ${truncationSummary} · omissions: ${omissions}`;
				return { content: [{ type: "text", text: `${header}\n${context}\n\n${run.advice}` }], details };
			} finally {
				ctx.ui.setStatus(ADVISOR_STATUS_BAR_KEY, undefined);
			}
		},
		renderCall(args, theme) {
			const question = args.question?.trim();
			return new Text(theme.fg("dim", question ? `Bro advisor · ${question}` : "Bro advisor · consulting…"));
		},
		renderResult(result, options, theme) {
			const details = result.details as AdvisorToolDetails | undefined;
			if (options.isPartial) {
				const label = new Text(theme.fg("dim", details ? advisorAttemptLabel(details) : "Bro advisor · investigating…"));
				// Expanded + running: the simplest native tail -- one dim line per bounded recent
				// activity label, nothing fancier than the compact renderer above.
				if (!options.expanded || !details?.activity?.length) return label;
				const container = new Container();
				container.addChild(label);
				for (const line of details.activity) {
					container.addChild(new Text(theme.fg("dim", `  ${advisorActivityPreview(line)}`)));
				}
				return container;
			}
			if (!options.expanded && details?.status === "done") return new Text(theme.fg("accent", advisorAttemptLabel(details)));
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (!options.expanded) {
				const firstLine = text.split("\n").find((line) => line.trim()) ?? "(no advice)";
				return new Text(`${theme.fg("accent", "Bro advisor")}${theme.fg("dim", ` · ${firstLine}`)}`);
			}
			return new Markdown(text, 0, 0, getMarkdownTheme());
		},
	});
}
