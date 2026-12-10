import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { ComposerModal } from "./composer-modal.ts";
import { openBroOverlay, startProgressClock } from "./modal-kit.ts";
import { readSettings } from "./settings.ts";
import {
	appendShowTurn,
	boundShowViews,
	captureShowTranscript,
	copyableShowContent,
	formatShowTranscript,
	MAX_SHOW_TURNS_STORED,
	openShowHtml,
	parseShowArguments,
	removeShowViewer,
	runShowTurn,
	sessionShowSlug,
	showViewerPath,
	type ShowThread,
} from "./show.ts";
import { hasBroCustomUi } from "./ui-capabilities.ts";
import { errorMessage } from "./util.ts";

export type ShowInitialRequest = { turns?: number; steering: string };

export type ShowComposerAction =
	| { kind: "open" }
	| { kind: "refresh"; turns?: number; steering: string }
	| { kind: "retry" }
	| { kind: "start" }
	| { kind: "copy" }
	| { kind: "clear" }
	| { kind: "help" }
	| { kind: "follow-up"; text: string }
	| { kind: "invalid"; message: string };

export const SHOW_MODAL_HELP = [
	"## Show · Visual Explainer",
	"",
	"Turn recent conversation text into interactive browser visuals (any Mermaid diagram, SVG, or HTML/CSS) with a concise terminal summary. Only user and assistant text is captured — never tool calls, tool results, or workspace files.",
	"",
	"- **Type any message** — start with a focus query, or refine the current visual (e.g. *zoom into the retry path*, *add a state diagram*)",
	"- **Empty Enter** — draw recent turns (when empty) or retry the latest turn",
	"- `/open` or **Ctrl+O** — open the interactive visual in your browser (updates overwrite the same tab file, so browser reload works too)",
	"- `/refresh [n-turns] [query]` — recapture fresh conversation turns from the main session",
	"- `/retry` — regenerate the latest turn using the already-captured transcript",
	"- `/copy` — copy the latest summary and raw diagram blocks",
	"- `/clear` — reset this Show thread",
	"- `/help` — show these controls (**Esc** returns to the thread, or closes)",
].join("\n");

export function parseShowComposerCommand(raw: string, hasTurns: boolean): ShowComposerAction {
	const trimmed = raw.trim();
	if (!trimmed) return hasTurns ? { kind: "retry" } : { kind: "start" };
	if (!trimmed.startsWith("/")) return { kind: "follow-up", text: trimmed };

	const firstSpace = trimmed.search(/\s/);
	const command = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
	const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace).trim();

	if (command === "/open" || command === "/retry" || command === "/copy" || command === "/clear" || command === "/help") {
		return rest
			? { kind: "invalid", message: `${command} takes no arguments.` }
			: { kind: command.slice(1) as "open" | "retry" | "copy" | "clear" | "help" };
	}
	if (command === "/refresh") {
		const parsed = parseShowArguments(rest);
		return parsed.invalid
			? { kind: "invalid", message: "Use /refresh [n-turns] [query]." }
			: {
					kind: "refresh",
					turns: parsed.requested === undefined ? undefined : Number(parsed.requested),
					steering: parsed.steering,
				};
	}
	return { kind: "invalid", message: `Unknown Show command: ${command}. Use /help to see commands.` };
}

function ensureSessionKey(ctx: ExtensionCommandContext, thread: ShowThread): string {
	const sessionFile = ctx.sessionManager.getSessionFile?.();
	if (sessionFile) {
		thread.sessionKey = sessionShowSlug(sessionFile);
	} else if (!thread.sessionKey) {
		thread.sessionKey = sessionShowSlug(undefined);
	}
	return thread.sessionKey;
}

type ShowRunAttempt =
	| { kind: "fresh"; turns?: number; steering: string; label: string }
	| { kind: "follow-up"; request: string }
	| { kind: "retry" };

function pendingSummaryFor(attempt: ShowRunAttempt): string {
	switch (attempt.kind) {
		case "fresh":
			return attempt.steering ? `${attempt.label} · ${attempt.steering}` : `${attempt.label} · Recent conversation turns`;
		case "follow-up":
			return `Refining · ${attempt.request}`;
		case "retry":
			return "Retrying last turn";
	}
}

async function executeShowAttempt(
	ctx: ExtensionCommandContext,
	thread: ShowThread,
	attempt: ShowRunAttempt,
	signal: AbortSignal,
	onProgress?: (text: string) => void,
): Promise<{ updatedViews: boolean }> {
	const settings = await readSettings();
	signal.throwIfAborted();

	if (attempt.kind === "fresh" || !thread.transcript) {
		const turnsRequested = (attempt.kind === "fresh" ? attempt.turns : undefined) ?? settings.showTurns;
		const steering = attempt.kind === "fresh" ? attempt.steering : attempt.kind === "follow-up" ? attempt.request : "";
		const captured = captureShowTranscript(ctx, turnsRequested);
		if (!captured?.text) throw new Error("Nothing to show yet. Start a conversation, then run /bro show again.");
		const result = await runShowTurn(captured.text, steering, signal, settings, { onProgress });
		signal.throwIfAborted();
		thread.transcript = captured;
		thread.turns = [];
		thread.currentViews = [];
		thread.previousViews = [];
		appendShowTurn(thread, steering, result.parsed, { model: result.model, preferences: result.preferences });
		return { updatedViews: thread.currentViews.length > 0 };
	}

	if (attempt.kind === "retry") {
		if (!thread.turns.length) {
			const result = await runShowTurn(thread.transcript.text, "", signal, settings, { onProgress });
			signal.throwIfAborted();
			appendShowTurn(thread, "", result.parsed, { model: result.model, preferences: result.preferences });
			return { updatedViews: result.parsed.views.length > 0 };
		}
		const last = thread.turns.at(-1)!;
		const prior = thread.turns.slice(0, -1);
		const isInitialTurn = prior.length === 0;
		const baseViews = isInitialTurn ? [] : [...(thread.previousViews ?? thread.currentViews)];
		const result = isInitialTurn
			? await runShowTurn(thread.transcript.text, last.request, signal, settings, { onProgress })
			: await runShowTurn(thread.transcript.text, "", signal, settings, {
					followUp: { turns: prior, currentViews: baseViews, request: last.request },
					onProgress,
				});
		signal.throwIfAborted();
		const bounded = result.parsed.views.length > 0 ? boundShowViews(result.parsed.views) : [];
		const summary = result.parsed.summary || (bounded.length ? `Generated ${bounded.length} visual view${bounded.length > 1 ? "s" : ""}.` : "");
		thread.turns = [
			...prior,
			{ request: last.request, summary, viewTitles: bounded.map((view) => view.title) },
		].slice(-MAX_SHOW_TURNS_STORED);
		thread.previousViews = baseViews;
		thread.currentViews = bounded.length > 0 ? bounded : baseViews;
		thread.model = result.model;
		thread.preferences = result.preferences;
		return { updatedViews: bounded.length > 0 };
	}

	// Follow-up refinement turn using the already-captured transcript + compact history + latest views.
	const result = await runShowTurn(thread.transcript.text, "", signal, settings, {
		followUp: {
			turns: thread.turns,
			currentViews: thread.currentViews,
			request: attempt.request,
		},
		onProgress,
	});
	signal.throwIfAborted();
	appendShowTurn(thread, attempt.request, result.parsed, { model: result.model, preferences: result.preferences });
	return { updatedViews: result.parsed.views.length > 0 };
}

export async function openShowModal(
	ctx: ExtensionCommandContext,
	thread: ShowThread,
	initial?: ShowInitialRequest,
): Promise<void> {
	const sessionKey = ensureSessionKey(ctx, thread);

	if (!hasBroCustomUi(ctx)) {
		if (!initial) {
			ctx.ui.notify("Show's interactive view requires Pi TUI. Use /bro show <query> or /bro show <n-turns> [query] to run without it.", "warning");
			return;
		}
		await executeShowAttempt(ctx, thread, { kind: "fresh", turns: initial.turns, steering: initial.steering, label: "/bro show" }, new AbortController().signal);
		if (thread.currentViews.length > 0) {
			await showViewerPath(thread.currentViews, { sessionKey, title: thread.turns.at(-1)?.request || "Bro · Show" }, (message) =>
				ctx.ui.notify(message, "warning"),
			);
		} else {
			await removeShowViewer(sessionKey);
		}
		return;
	}

	const buildArtifact = () =>
		showViewerPath(
			thread.currentViews,
			{ sessionKey, title: thread.turns.at(-1)?.request || "Bro · Show" },
			(message) => ctx.ui.notify(message, "warning"),
		);

	let htmlPath = thread.currentViews.length > 0 ? await buildArtifact() : undefined;
	let view: "thread" | "help" = thread.turns.length > 0 ? "thread" : "help";
	let errorText = "";

	await openBroOverlay<void>(ctx, (tui, theme, _keys, done) => {
		let closed = false;
		let controller: AbortController | undefined;
		let stopProgress: (() => void) | undefined;

		const dispose = () => {
			if (closed) return;
			closed = true;
			thread.draft = modal.getComposerText();
			stopProgress?.();
			controller?.abort();
		};

		const idleHint = () => {
			if (view === "help" && thread.turns.length > 0) return "Enter run · Esc back";
			if (htmlPath) return "Enter follow-up/retry · Ctrl+O open · /refresh · /copy · /help · Esc close";
			return "Enter draw/follow-up · /refresh · /help · Esc close";
		};

		const modal = new ComposerModal(
			tui,
			theme,
			() => {
				dispose();
				done(undefined);
			},
			submit,
			dispose,
			{
				title: "Bro · show",
				inputLabel: "Follow-up or /open · /refresh · /retry · /copy · /clear · /help",
				idleHint,
			},
		);

		const display = (scroll: "start" | "end" | "keep" = "end") => {
			const count = thread.currentViews.length;
			const modeLabel = count > 0 ? `${count} view${count > 1 ? "s" : ""}` : "conversation-only";
			modal.setCustomMode(modeLabel + (thread.preferences ? " · prefs" : ""));
			modal.setModel(thread.model ?? "");
			modal.setText(view === "help" || !thread.turns.length ? SHOW_MODAL_HELP : formatShowTranscript(thread, Boolean(htmlPath)));
			modal.setNotice(errorText, errorText ? "error" : "info");
			if (scroll === "start") modal.scrollToStart();
			else if (scroll === "end") modal.scrollToEnd();
		};

		const openInBrowser = () => {
			if (!htmlPath) {
				modal.setNotice("No visual to open yet. Draw a diagram first.", "warning");
				return;
			}
			const opened = openShowHtml(htmlPath);
			modal.setNotice(
				opened ? "Opening visual in browser" : `Could not open ${htmlPath}. Reopen /bro show to rebuild it.`,
				opened ? "info" : "error",
			);
		};

		const copy = () => {
			const content = copyableShowContent(thread);
			if (!content) {
				modal.setNotice("Nothing to copy yet.", "warning");
				return;
			}
			void copyToClipboard(content)
				.then(() => {
					if (!closed) modal.setNotice("Copied summary and views.", "success");
				})
				.catch((error) => {
					if (!closed) modal.setNotice(`Copy failed: ${errorMessage(error)}`, "error");
				});
		};

		const run = async (attempt: ShowRunAttempt, rawInput?: string) => {
			if (controller || closed) return;
			const current = new AbortController();
			controller = current;
			errorText = "";
			modal.setPending(pendingSummaryFor(attempt));
			modal.setRunning(true);
			modal.setNotice("");
			let phase = attempt.kind === "follow-up" ? "Refining visuals" : "Drawing visuals";
			const stop = startProgressClock(current.signal, (seconds) => {
				if (!closed) modal.setProgress(`${phase} · ${seconds}s`);
			});
			stopProgress = stop;

			try {
				const outcome = await executeShowAttempt(ctx, thread, attempt, current.signal, (streamed) => {
					if (closed) return;
					phase = "Receiving output";
					modal.setText(streamed);
				});
				if (closed) return;
				if (thread.currentViews.length > 0) {
					htmlPath = await buildArtifact();
				} else {
					htmlPath = undefined;
					await removeShowViewer(sessionKey);
				}
				if (closed) return;
				view = "thread";
				display("end");
				if (htmlPath && attempt.kind !== "fresh" && outcome.updatedViews) {
					modal.setNotice("Visual updated — reload open tab or press Ctrl+O.", "info");
				}
			} catch (error) {
				if (closed) return;
				errorText = (attempt.kind === "retry" ? "Retry failed: " : "") + errorMessage(error);
				display("keep");
				if (rawInput && !modal.getComposerText().trim()) modal.setComposerText(rawInput);
			} finally {
				stop();
				stopProgress = undefined;
				controller = undefined;
				if (!closed) modal.setRunning(false);
			}
		};

		function submit(raw: string): void {
			if (controller || closed) return;
			const action = parseShowComposerCommand(raw, thread.turns.length > 0);
			if (action.kind === "invalid") {
				modal.setNotice(action.message, "warning");
				return;
			}
			modal.clearComposer();
			thread.draft = undefined;
			errorText = "";
			switch (action.kind) {
				case "open":
					openInBrowser();
					return;
				case "copy":
					copy();
					return;
				case "clear":
					thread.transcript = undefined;
					thread.turns = [];
					thread.currentViews = [];
					thread.previousViews = undefined;
					thread.model = undefined;
					thread.preferences = undefined;
					htmlPath = undefined;
					void removeShowViewer(sessionKey);
					view = "help";
					display("start");
					return;
				case "help":
					view = "help";
					display("start");
					return;
				case "start":
					void run({ kind: "fresh", steering: "", label: "/bro show" });
					return;
				case "retry":
					void run({ kind: "retry" });
					return;
				case "refresh":
					void run({ kind: "fresh", turns: action.turns, steering: action.steering, label: "/refresh" }, raw);
					return;
				case "follow-up":
					void run({ kind: "follow-up", request: action.text }, raw);
					return;
			}
		}

		// Non-conflicting shortcuts only: never bind bare single letters on a free-text composer.
		modal.onKey = (data) => {
			if (!controller && view === "help" && thread.turns.length > 0 && matchesKey(data, "escape")) {
				view = "thread";
				errorText = "";
				display("end");
				return true;
			}
			if (!controller && matchesKey(data, "ctrl+o")) {
				openInBrowser();
				return true;
			}
			return false;
		};

		display(view === "help" ? "start" : "end");
		if (thread.draft) modal.setComposerText(thread.draft);
		if (initial) {
			queueMicrotask(() => {
				void run({ kind: "fresh", turns: initial.turns, steering: initial.steering, label: "/bro show" });
			});
		}
		return modal;
	}, { mouse: true });
}
