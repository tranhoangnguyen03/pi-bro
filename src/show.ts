import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runBackendText } from "./backend.ts";
import { buildShowPrompt, type ShowFollowUpContext, type ShowHistoryEntry } from "./prompt.ts";
import { type BroSettings, readPreferences, selectionForCapability, selectionLabel } from "./settings.ts";
import { type BroSource, MAX_TEXT_LENGTH } from "./sources.ts";
import { errorMessage } from "./util.ts";

// /bro show: capture only the user- and assistant-visible conversation text of
// recent session turns and let the show prompt build browser-first visuals plus
// a concise terminal summary. Tool calls, tool results, reasoning, and images
// never leave the session -- this is a structural role/content-type filter.
type CapturedTurn = { entries: string[]; startsTurn: boolean };

export type ShowViewKind = "mermaid" | "svg" | "html";
export type ShowView = { kind: ShowViewKind; title: string; source: string };
export type ParsedShowReply = { summary: string; views: ShowView[] };

export type ShowTurnRecord = ShowHistoryEntry;

export const MAX_SHOW_TURNS_STORED = 20;
export const MAX_SHOW_VIEWS_CHARS = 120_000;

export type ShowThread = {
	sessionKey?: string;
	transcript?: BroSource;
	turns: ShowTurnRecord[];
	currentViews: ShowView[];
	previousViews?: ShowView[];
	model?: string;
	preferences?: boolean;
	draft?: string;
};

function showTextContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
			text += `${(part as { text?: string }).text ?? ""}\n`;
		}
	}
	return text.trim();
}

export function showEntriesForMessage(message: { role?: string; content?: unknown }): string[] {
	if (message.role === "user") {
		const text = showTextContent(message.content);
		return text ? [`## user\n${JSON.stringify(text)}`] : [];
	}
	if (message.role === "assistant") {
		const text = showTextContent(message.content);
		return text ? [`## assistant\n${JSON.stringify(text)}`] : [];
	}
	return [];
}

function serializeShowTurns(turns: readonly CapturedTurn[]): string {
	return turns.flatMap((turn) => turn.entries).join("\n\n");
}

export function captureShowTranscript(ctx: ExtensionCommandContext, turnsRequested: number, maxLength = MAX_TEXT_LENGTH): BroSource | undefined {
	if (!Number.isSafeInteger(maxLength) || maxLength < 128) throw new Error("Transcript limit must be an integer of at least 128 characters.");
	const turns: CapturedTurn[] = [];
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "message") continue;
		const message = entry.message as { role?: string; stopReason?: string };
		// Aborted assistant text is a half-written claim, not a report.
		if (message.role === "assistant" && (message.stopReason === "abort" || message.stopReason === "aborted")) continue;
		const entries = showEntriesForMessage(message);
		// A user message always marks a turn boundary even when it has no
		// capturable text (image-only, whitespace-only): the turn must still
		// count, or /bro show 1 would silently over-capture earlier turns.
		if (message.role === "user") turns.push({ entries, startsTurn: true });
		else if (entries.length) turns.push({ entries, startsTurn: false });
	}

	let start = 0;
	let seen = 0;
	for (let index = turns.length - 1; index >= 0; index -= 1) {
		if (!turns[index]!.startsTurn) continue;
		seen += 1;
		if (seen === turnsRequested) {
			start = index;
			break;
		}
	}
	if (seen === 0) return undefined;

	let text = serializeShowTurns(turns.slice(start));
	while (text.length > maxLength && start < turns.length - 1) {
		let next = turns.length;
		for (let index = start + 1; index < turns.length; index += 1) {
			if (turns[index]!.startsTurn) {
				next = index;
				break;
			}
		}
		if (next >= turns.length) break;
		start = next;
		text = serializeShowTurns(turns.slice(start));
	}
	if (text.length > maxLength) {
		// Prefer the newest complete messages even within an oversized single turn.
		const entries = turns.slice(start).flatMap((turn) => turn.entries);
		const notice = "[… earlier messages truncated …]\n";
		while (entries.length > 1 && entries.join("\n\n").length + notice.length > maxLength) entries.shift();
		text = entries.join("\n\n");
		if (text.length + notice.length > maxLength) {
			const newline = text.indexOf("\n");
			const header = text.slice(0, newline);
			const content = JSON.parse(text.slice(newline + 1)) as string;
			const marker = "[… earlier text truncated …] ";
			let tail = content.slice(-(maxLength - header.length - marker.length - 8));
			while (`${header}\n${JSON.stringify(marker + tail)}`.length > maxLength) tail = tail.slice(Math.max(1, Math.floor(tail.length / 10)));
			text = `${header}\n${JSON.stringify(marker + tail)}`;
		} else text = notice + text;
	}
	const kept = turns.slice(start).filter((turn) => turn.startsTurn).length;
	return { text: text.trim(), label: `last ${Math.max(1, kept)} turn${kept > 1 ? "s" : ""} · conversation only` };
}

export interface ParsedShowArguments {
	// undefined means "use the configured default"; invalid leading numeric tokens report `invalid` instead.
	requested?: string;
	steering: string;
	invalid: boolean;
}

// A leading token is only ever treated as the turn count, never as the start of the query — so
// "/bro show 1 404 handler" is count 1, query "404 handler", not an ambiguous double-numeric query.
export function parseShowArguments(value: string): ParsedShowArguments {
	const trimmed = value.trim();
	const firstSpace = trimmed.search(/\s/);
	const firstToken = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
	const looksLikeCount = firstToken !== "" && /^-?\d+(?:\.\d+)?$/.test(firstToken);
	if (!looksLikeCount) return { steering: trimmed, invalid: false };

	// Slicing the raw remainder (instead of split(/\s+/).join(" ")) keeps the query's original spacing intact.
	const steering = firstSpace === -1 ? "" : trimmed.slice(firstSpace).replace(/^\s+/, "");
	const valid = /^[1-9]\d*$/.test(firstToken) && Number.isSafeInteger(Number(firstToken));
	return { requested: valid ? firstToken : undefined, steering, invalid: !valid };
}

const VISUAL_FENCE_KINDS = new Set<string>(["mermaid", "svg", "html"]);

function parseFenceInfo(info: string): { kind: string; title?: string } {
	const trimmed = info.trim();
	if (!trimmed) return { kind: "" };
	const firstSpace = trimmed.search(/\s/);
	const kind = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
	const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim();
	const titleMatch = /(?:^|\s)title=(?:"([^"]*)"|'([^']*)')/.exec(rest);
	const title = (titleMatch?.[1] ?? titleMatch?.[2])?.trim();
	return { kind, ...(title ? { title } : {}) };
}

// Structural CommonMark-style fence parser: tracks fence char (` or ~) and length (>= 3),
// supports nested code blocks inside longer fences, extracts title="..." from the fence
// info string, and resolves preceding ## / ### headings only outside fences.
export function parseShowReply(text: string): ParsedShowReply {
	const lines = text.split(/\r?\n/);
	const views: ShowView[] = [];
	const summaryLines: string[] = [];

	let pendingHeading: { text: string; lineIndex: number } | undefined;
	let activeFence:
		| {
				char: "`" | "~";
				length: number;
				kind: string;
				title?: string;
				isVisual: boolean;
				rawLines: string[];
				bodyLines: string[];
				headingLineIndex?: number;
		  }
		| undefined;

	const dropSummaryHeading = (lineIndex: number | undefined) => {
		if (lineIndex === undefined) return;
		summaryLines[lineIndex] = "";
	};

	for (const line of lines) {
		if (!activeFence) {
			const openMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
			const fenceSeq = openMatch?.[1];
			const info = openMatch?.[2] ?? "";
			// Per CommonMark, backtick fence info strings cannot contain backticks.
			if (fenceSeq && !(fenceSeq[0] === "`" && info.includes("`"))) {
				const parsed = parseFenceInfo(info);
				const isVisual = VISUAL_FENCE_KINDS.has(parsed.kind);
				activeFence = {
					char: fenceSeq[0] as "`" | "~",
					length: fenceSeq.length,
					kind: parsed.kind,
					title: parsed.title ?? (isVisual ? pendingHeading?.text : undefined),
					isVisual,
					rawLines: [line],
					bodyLines: [],
					headingLineIndex: isVisual && !parsed.title ? pendingHeading?.lineIndex : undefined,
				};
				pendingHeading = undefined;
				continue;
			}

			const headingMatch = /^ {0,3}#{2,3}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
			if (headingMatch) {
				pendingHeading = { text: headingMatch[1]!.trim(), lineIndex: summaryLines.length };
				summaryLines.push(line);
				continue;
			}

			if (line.trim() !== "") pendingHeading = undefined;
			summaryLines.push(line);
			continue;
		}

		// Inside a fence: check for closing fence of same char and >= opening length.
		const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
		if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.length) {
			if (activeFence.isVisual) {
				const source = activeFence.bodyLines.join("\n").trim();
				if (source) {
					dropSummaryHeading(activeFence.headingLineIndex);
					views.push({
						kind: activeFence.kind as ShowViewKind,
						title: activeFence.title?.trim() || `View ${views.length + 1}`,
						source,
					});
				}
			} else {
				summaryLines.push(...activeFence.rawLines, line);
			}
			activeFence = undefined;
			continue;
		}

		activeFence.rawLines.push(line);
		activeFence.bodyLines.push(line);
	}

	// If a fence was unclosed at EOF, preserve non-visual text in summary (or drop incomplete visual).
	if (activeFence) {
		if (activeFence.isVisual) {
			const source = activeFence.bodyLines.join("\n").trim();
			if (source) {
				dropSummaryHeading(activeFence.headingLineIndex);
				views.push({
					kind: activeFence.kind as ShowViewKind,
					title: activeFence.title?.trim() || `View ${views.length + 1}`,
					source,
				});
			}
		} else {
			summaryLines.push(...activeFence.rawLines);
		}
	}

	const summary = summaryLines
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return { summary, views };
}

export function resolveShowThread(existing: ShowThread | undefined): ShowThread {
	return existing ?? { turns: [], currentViews: [] };
}

export function boundShowViews(views: readonly ShowView[], maxChars = MAX_SHOW_VIEWS_CHARS): ShowView[] {
	const kept: ShowView[] = [];
	let total = 0;
	for (const view of views) {
		const size = view.title.length + view.source.length;
		if (kept.length > 0 && total + size > maxChars) break;
		const source = size > maxChars ? view.source.slice(0, Math.max(0, maxChars - view.title.length)) : view.source;
		kept.push({ kind: view.kind, title: view.title, source });
		total += view.title.length + source.length;
	}
	return kept;
}

export function appendShowTurn(
	thread: ShowThread,
	request: string,
	reply: ParsedShowReply,
	meta: { model?: string; preferences?: boolean } = {},
): void {
	const bounded = reply.views.length > 0 ? boundShowViews(reply.views) : [];
	const summary = reply.summary || (bounded.length ? `Generated ${bounded.length} visual view${bounded.length > 1 ? "s" : ""}.` : "");
	const nextTurns = [
		...thread.turns,
		{
			request,
			summary,
			viewTitles: bounded.map((view) => view.title),
		},
	];
	thread.turns = nextTurns.slice(-MAX_SHOW_TURNS_STORED);
	thread.previousViews = [...thread.currentViews];
	if (bounded.length > 0) thread.currentViews = bounded;
	if (meta.model !== undefined) thread.model = meta.model;
	if (meta.preferences !== undefined) thread.preferences = meta.preferences;
}

export function formatShowTranscript(thread: ShowThread, hasHtml: boolean): string {
	const parts: string[] = [];
	if (thread.transcript?.label) {
		parts.push(`**Source:** ${thread.transcript.label}`);
	}
	for (const turn of thread.turns) {
		const heading = turn.request ? `> **You**\n>\n${turn.request.split(/\r?\n/).map((line) => (line ? `> ${line}` : ">")).join("\n")}\n\n` : "";
		const viewLine = turn.viewTitles.length
			? `\n\n_Views: ${turn.viewTitles.map((title) => `**${title}**`).join(" · ")}_`
			: "";
		parts.push(`${heading}**Bro**\n\n${turn.summary}${viewLine}`);
	}
	if (thread.currentViews.length > 0) {
		const count = thread.currentViews.length;
		const label = `${count} visual view${count > 1 ? "s" : ""} ready`;
		parts.push(hasHtml ? `[${label} — run \`/open\` or press **Ctrl+O** to open in browser]` : `[${label} — diagram file unavailable]`);
	}
	return parts.join("\n\n---\n\n");
}

export function copyableShowContent(thread: ShowThread): string {
	const latest = thread.turns.at(-1);
	const blocks: string[] = [];
	if (latest?.summary) blocks.push(latest.summary);
	for (const view of thread.currentViews) {
		const escapedTitle = view.title.replace(/"/g, "'");
		blocks.push(`\`\`\`${view.kind} title="${escapedTitle}"\n${view.source}\n\`\`\``);
	}
	return blocks.join("\n\n").trim();
}

export function showHtmlDirectory(): string {
	// Per-uid directory so session artifacts never collide across users in a shared /tmp.
	return join(tmpdir(), `pi-bro-${typeof process.getuid === "function" ? process.getuid() : "user"}`);
}

export function sessionShowSlug(sessionKey?: string): string {
	const seed = sessionKey?.trim() || randomBytes(8).toString("hex");
	return createHash("sha256").update(seed).digest("hex").slice(0, 12);
}

export function sessionShowHtmlPath(sessionKey?: string): string {
	return join(showHtmlDirectory(), `bro-show-${sessionShowSlug(sessionKey)}.html`);
}

function escapeJsonForScript(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/&/g, "\\u0026")
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
}

async function vendoredMermaid(): Promise<string> {
	let library: string;
	try {
		library = await readFile(new URL("./vendor/mermaid.min.js", import.meta.url), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		library = await readFile(new URL("../src/vendor/mermaid.min.js", import.meta.url), "utf8");
	}
	// Inlined in <script>: "<!--" or "<script" would change how HTML parses the element. Every
	// occurrence sits inside a JS string or regex literal, where \x3C is the same character.
	return library.replace(/<(?=!--|\/?script)/gi, "\\x3C");
}

const VIEWER_SCRIPT = `(() => {
"use strict";
const payload = JSON.parse(document.getElementById("bro-views").textContent || "{}");
const views = Array.isArray(payload.views) ? payload.views : [];
const tabsEl = document.getElementById("tabs");
const stageEl = document.getElementById("stage");
const statusEl = document.getElementById("status");
const sourcePre = document.getElementById("source-pre");
const sourceDetails = document.getElementById("source-details");
const titleEl = document.getElementById("doc-title");
const copySrcBtn = document.getElementById("copy-src");
const copySvgBtn = document.getElementById("copy-svg");
const downloadSvgBtn = document.getElementById("download-svg");
const zoomInBtn = document.getElementById("zoom-in");
const zoomOutBtn = document.getElementById("zoom-out");
const zoomResetBtn = document.getElementById("zoom-reset");
const themeBtn = document.getElementById("theme-toggle");

if (payload.title) titleEl.textContent = payload.title;

let activeIndex = 0;
let zoom = 1;
let panX = 0;
let panY = 0;
let theme = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
let lastRenderedSvg = "";
let renderSeq = 0;

function applyTheme() {
	document.documentElement.setAttribute("data-theme", theme);
	themeBtn.textContent = theme === "dark" ? "Light mode" : "Dark mode";
}

function setStatus(message, isError) {
	statusEl.textContent = message;
	statusEl.className = isError ? "status error" : "status";
}

function iframeDoc(view, currentTheme, scale) {
	const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \\'none\\'; style-src \\'unsafe-inline\\'; img-src data:;">';
	const isDark = currentTheme === "dark";
	const bg = isDark ? "#131a22" : "#ffffff";
	const fg = isDark ? "#e6edf3" : "#1f2937";
	const muted = isDark ? "#9aa7b4" : "#52606d";
	const border = isDark ? "#334155" : "#d0d7de";
	const card = isDark ? "#1c2633" : "#f6f8fa";
	const baseCss = [
		":root{color-scheme:" + currentTheme + ";--bg:" + bg + ";--fg:" + fg + ";--muted:" + muted + ";--border:" + border + ";--card:" + card + "}",
		"*{box-sizing:border-box}",
		"html,body{margin:0;padding:16px;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,-apple-system,sans-serif;overflow:auto}",
		".bro-zoom{transform-origin:0 0;transform:scale(" + scale + ");width:" + (100 / scale) + "%}",
		".bro-svg-wrap{display:flex;justify-content:center;align-items:flex-start;min-height:100%}",
		".bro-svg-wrap svg{max-width:100%;height:auto}",
	].join("");
	const body = view.kind === "svg"
		? '<div class="bro-zoom"><div class="bro-svg-wrap">' + view.source + "</div></div>"
		: '<div class="bro-zoom">' + view.source + "</div>";
	return '<!doctype html><html lang="en" data-theme="' + currentTheme + '"><head><meta charset="utf-8">' + csp + "<style>" + baseCss + "</style></head><body>" + body + "</body></html>";
}

function updateTransform() {
	const inner = stageEl.querySelector(".mermaid-pan");
	if (inner) inner.style.transform = "translate(" + panX + "px," + panY + "px) scale(" + zoom + ")";
}

function attachPanZoom(viewport) {
	let dragging = false;
	let startX = 0;
	let startY = 0;
	let origX = 0;
	let origY = 0;
	viewport.addEventListener("pointerdown", (event) => {
		if (event.button !== 0) return;
		dragging = true;
		startX = event.clientX;
		startY = event.clientY;
		origX = panX;
		origY = panY;
		viewport.setPointerCapture(event.pointerId);
		viewport.classList.add("dragging");
	});
	viewport.addEventListener("pointermove", (event) => {
		if (!dragging) return;
		panX = origX + (event.clientX - startX);
		panY = origY + (event.clientY - startY);
		updateTransform();
	});
	const endDrag = () => {
		dragging = false;
		viewport.classList.remove("dragging");
	};
	viewport.addEventListener("pointerup", endDrag);
	viewport.addEventListener("pointercancel", endDrag);
	viewport.addEventListener("wheel", (event) => {
		if (!event.ctrlKey && !event.metaKey) return;
		event.preventDefault();
		const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
		zoom = Math.max(0.25, Math.min(4, zoom * factor));
		updateTransform();
	}, { passive: false });
}

function renderTabs() {
	tabsEl.replaceChildren();
	if (views.length <= 1) {
		tabsEl.hidden = true;
		return;
	}
	tabsEl.hidden = false;
	views.forEach((view, index) => {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = index === activeIndex ? "tab active" : "tab";
		btn.setAttribute("role", "tab");
		btn.setAttribute("aria-selected", index === activeIndex ? "true" : "false");
		btn.textContent = view.title + " (" + view.kind + ")";
		btn.addEventListener("click", () => {
			activeIndex = index;
			zoom = 1;
			panX = 0;
			panY = 0;
			renderActive();
		});
		tabsEl.appendChild(btn);
	});
}

async function renderActive() {
	const currentSeq = ++renderSeq;
	renderTabs();
	stageEl.replaceChildren();
	lastRenderedSvg = "";
	const view = views[activeIndex];
	if (!view) {
		setStatus("No visual views in this document.", false);
		sourcePre.textContent = "";
		copySvgBtn.disabled = true;
		downloadSvgBtn.disabled = true;
		return;
	}
	sourcePre.textContent = view.source;
	sourceDetails.open = false;

	if (view.kind === "mermaid") {
		setStatus("Rendering " + view.title + "…", false);
		try {
			mermaid.initialize({
				startOnLoad: false,
				securityLevel: "strict",
				theme: theme === "dark" ? "dark" : "default",
				htmlLabels: false,
				flowchart: { htmlLabels: false },
			});
			const result = await mermaid.render("bro-m-" + currentSeq, view.source);
			if (currentSeq !== renderSeq) return;
			lastRenderedSvg = result.svg;
			const viewport = document.createElement("div");
			viewport.className = "mermaid-viewport";
			const pan = document.createElement("div");
			pan.className = "mermaid-pan";
			const parser = new DOMParser();
			const doc = parser.parseFromString(result.svg, "image/svg+xml");
			const svgNode = doc.documentElement;
			if (svgNode && svgNode.nodeName.toLowerCase() === "svg") {
				pan.appendChild(document.importNode(svgNode, true));
			} else {
				throw new Error("Mermaid did not return an SVG element.");
			}
			viewport.appendChild(pan);
			attachPanZoom(viewport);
			stageEl.appendChild(viewport);
			updateTransform();
			copySvgBtn.disabled = false;
			downloadSvgBtn.disabled = false;
			setStatus(view.title + " · drag to pan · Ctrl/Cmd+wheel or +/- to zoom", false);
		} catch (error) {
			if (currentSeq !== renderSeq) return;
			const box = document.createElement("div");
			box.className = "error-box";
			const heading = document.createElement("strong");
			heading.textContent = "Could not render Mermaid diagram";
			const msg = document.createElement("p");
			msg.textContent = error && error.message ? String(error.message) : String(error);
			const pre = document.createElement("pre");
			pre.textContent = view.source;
			box.appendChild(heading);
			box.appendChild(msg);
			box.appendChild(pre);
			stageEl.appendChild(box);
			copySvgBtn.disabled = true;
			downloadSvgBtn.disabled = true;
			setStatus("Mermaid syntax error in " + view.title + " (raw source shown below)", true);
		}
		return;
	}

	// HTML and SVG views render in a strictly sandboxed iframe (no scripts, no same-origin).
	const iframe = document.createElement("iframe");
	iframe.className = "sandbox-frame";
	iframe.setAttribute("sandbox", "");
	iframe.setAttribute("title", view.title);
	iframe.srcdoc = iframeDoc(view, theme, zoom);
	stageEl.appendChild(iframe);
	const isSvg = view.kind === "svg";
	copySvgBtn.disabled = !isSvg;
	downloadSvgBtn.disabled = !isSvg;
	setStatus(view.title + " · sandboxed " + view.kind.toUpperCase() + " view", false);
}

function activeSvgSource() {
	const view = views[activeIndex];
	if (!view) return "";
	if (view.kind === "svg") return view.source;
	if (view.kind === "mermaid") return lastRenderedSvg;
	return "";
}

copySrcBtn.addEventListener("click", async () => {
	const view = views[activeIndex];
	if (!view) return;
	try {
		await navigator.clipboard.writeText(view.source);
		setStatus("Copied source for " + view.title, false);
	} catch {
		setStatus("Clipboard unavailable in this browser context", true);
	}
});

copySvgBtn.addEventListener("click", async () => {
	const svg = activeSvgSource();
	if (!svg) return;
	try {
		await navigator.clipboard.writeText(svg);
		setStatus("Copied SVG for " + views[activeIndex].title, false);
	} catch {
		setStatus("Clipboard unavailable in this browser context", true);
	}
});

downloadSvgBtn.addEventListener("click", () => {
	const svg = activeSvgSource();
	if (!svg) return;
	const slug = (views[activeIndex].title || "diagram").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "diagram";
	const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = slug + ".svg";
	a.click();
	setTimeout(() => URL.revokeObjectURL(url), 1000);
});

zoomInBtn.addEventListener("click", () => {
	zoom = Math.min(4, Math.round(zoom * 1.2 * 100) / 100);
	const view = views[activeIndex];
	if (view && view.kind === "mermaid") updateTransform();
	else renderActive();
});

zoomOutBtn.addEventListener("click", () => {
	zoom = Math.max(0.25, Math.round((zoom / 1.2) * 100) / 100);
	const view = views[activeIndex];
	if (view && view.kind === "mermaid") updateTransform();
	else renderActive();
});

zoomResetBtn.addEventListener("click", () => {
	zoom = 1;
	panX = 0;
	panY = 0;
	const view = views[activeIndex];
	if (view && view.kind === "mermaid") updateTransform();
	else renderActive();
});

themeBtn.addEventListener("click", () => {
	theme = theme === "dark" ? "light" : "dark";
	applyTheme();
	renderActive();
});

applyTheme();
renderActive();
})();`;

const VIEWER_STYLES = `
:root{color-scheme:light dark;--bg:#f4f6f8;--paper:#ffffff;--text:#1d2b39;--dim:#526477;--line:#cbd5e1;--accent:#1775ac;--soft:#e9f0f6;--err-bg:#fef2f2;--err-fg:#991b1b;--err-line:#fecaca}
:root[data-theme="dark"]{color-scheme:dark;--bg:#0f161e;--paper:#16202a;--text:#e6edf3;--dim:#9aa7b4;--line:#2d3d4f;--accent:#6ec1e4;--soft:#1f2d3b;--err-bg:#2a1416;--err-fg:#fca5a5;--err-line:#7f1d1d}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;min-height:100vh}
header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 16px;background:var(--paper);border-bottom:1px solid var(--line)}
header h1{margin:0;font-size:15px;font-weight:650}
.toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
button{font:inherit;font-size:12.5px;background:var(--paper);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:4px 10px;cursor:pointer}
button:hover:not(:disabled){background:var(--soft)}
button:disabled{opacity:.45;cursor:not-allowed}
.tabs{display:flex;gap:6px;flex-wrap:wrap;padding:8px 16px;background:var(--soft);border-bottom:1px solid var(--line)}
.tabs[hidden]{display:none}
.tab.active{background:var(--accent);color:#fff;border-color:var(--accent)}
.status{padding:6px 16px;font-size:12.5px;color:var(--dim);border-bottom:1px solid var(--line);background:var(--paper)}
.status.error{background:var(--err-bg);color:var(--err-fg)}
main{flex:1;padding:14px 16px;display:flex;flex-direction:column;gap:12px;min-height:0}
#stage{flex:1;background:var(--paper);border:1px solid var(--line);border-radius:8px;overflow:hidden;min-height:420px;display:flex;flex-direction:column}
.mermaid-viewport{flex:1;overflow:hidden;cursor:grab;padding:16px;min-height:calc(100vh - 180px);display:flex;align-items:flex-start;justify-content:center}
.mermaid-viewport.dragging{cursor:grabbing}
.mermaid-pan{transform-origin:0 0}
.sandbox-frame{width:100%;height:calc(100vh - 180px);min-height:420px;border:0;display:block;background:var(--paper)}
.error-box{margin:16px;padding:14px 16px;background:var(--err-bg);color:var(--err-fg);border:1px solid var(--err-line);border-radius:6px}
.error-box pre{margin:10px 0 0;padding:10px;background:var(--paper);color:var(--text);border:1px solid var(--line);border-radius:4px;overflow:auto;white-space:pre-wrap}
details{background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:8px 12px}
details summary{cursor:pointer;color:var(--dim);font-size:13px}
details pre{margin:8px 0 0;overflow:auto;max-height:40vh;font-size:12.5px;white-space:pre-wrap}
`.trim();

export async function buildShowViewerHtml(views: readonly ShowView[], title = "Bro · Show"): Promise<string> {
	const library = await vendoredMermaid();
	const hash = (script: string) => `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
	const dataJson = escapeJsonForScript({ title, views });
	const csp = `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src ${hash(library)} ${hash(VIEWER_SCRIPT)}`;
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Bro · Show</title>
<style>${VIEWER_STYLES}</style>
</head>
<body>
<header>
<h1 id="doc-title">Bro · Show</h1>
<div class="toolbar">
<button type="button" id="zoom-out">Zoom −</button>
<button type="button" id="zoom-reset">Reset</button>
<button type="button" id="zoom-in">Zoom +</button>
<button type="button" id="theme-toggle">Dark mode</button>
<button type="button" id="copy-src">Copy source</button>
<button type="button" id="copy-svg">Copy SVG</button>
<button type="button" id="download-svg">Download SVG</button>
</div>
</header>
<nav class="tabs" id="tabs" role="tablist" hidden></nav>
<div class="status" id="status" role="status">Loading…</div>
<main>
<div id="stage"></div>
<details id="source-details"><summary>View source</summary><pre id="source-pre"></pre></details>
</main>
<script type="application/json" id="bro-views">${dataJson}</script>
<script>${library}</script>
<script>${VIEWER_SCRIPT}</script>
</body>
</html>`;
}

export async function writeShowViewer(
	views: readonly ShowView[],
	options: { sessionKey?: string; title?: string } = {},
): Promise<string> {
	const page = await buildShowViewerHtml(views, options.title);
	const directory = showHtmlDirectory();
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const targetPath = sessionShowHtmlPath(options.sessionKey);
	const tempPath = `${targetPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	await writeFile(tempPath, `${page}\n`, { encoding: "utf8", mode: 0o600 });
	try {
		await rename(tempPath, targetPath);
	} catch (error) {
		await rm(tempPath, { force: true }).catch(() => {});
		throw error;
	}
	return targetPath;
}

export async function removeShowViewer(sessionKey?: string): Promise<void> {
	if (!sessionKey?.trim()) return;
	await rm(sessionShowHtmlPath(sessionKey), { force: true }).catch(() => {});
}

// A diagram that cannot be written must not cost the reply: keep the text and warn instead.
export async function showViewerPath(
	views: readonly ShowView[],
	options: { sessionKey?: string; title?: string },
	warn: (message: string) => void,
): Promise<string | undefined> {
	if (!views.length) return undefined;
	try {
		return await writeShowViewer(views, options);
	} catch (error) {
		warn(`Diagram file unavailable: ${errorMessage(error)}`);
		return undefined;
	}
}

export function openShowHtml(path: string): boolean {
	if (process.platform === "win32") {
		const result = spawnSync("cmd", ["/c", "start", "", path], { stdio: "ignore", timeout: 5_000 });
		return result.status === 0;
	}
	const opener = process.platform === "darwin" ? "open" : "xdg-open";
	const result = spawnSync(opener, [path], { stdio: "ignore", timeout: 5_000 });
	return result.status === 0;
}

export async function runShowTurn(
	transcript: string,
	steering: string,
	signal: AbortSignal,
	settings: BroSettings,
	options: { followUp?: ShowFollowUpContext; onProgress?: (text: string) => void } = {},
): Promise<{ text: string; parsed: ParsedShowReply; model: string; preferences: boolean }> {
	const selection = selectionForCapability(settings, "show");
	const preferences = await readPreferences();
	const prompt = buildShowPrompt(transcript, steering, preferences, options.followUp);
	const text = await runBackendText(prompt, selection, signal, options.onProgress, "show");
	return { text, parsed: parseShowReply(text), model: selectionLabel(selection), preferences: Boolean(preferences) };
}
