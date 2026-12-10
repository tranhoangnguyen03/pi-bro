import "./env-agy.ts";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	matchesKey,
	ProcessTerminal,
	SelectList,
	truncateToWidth,
	TuiAltScreen,
	visibleWidth,
	type Component,
	type OverlayHandle,
	type OverlayOptions,
	type TUI,
} from "@earendil-works/pi-tui";
import { cleanChildEnv, DEFAULT_KILL_ESCALATION_MS } from "../backends/cli-process.ts";
import { BRO_OVERLAY } from "../modal-kit.ts";
import { getBroSelectListTheme } from "../ui-host.ts";
import { errorMessage } from "../util.ts";
import type { AgySessionManager } from "./transcript.ts";

const ANSI = {
	reset: "\x1b[0m",
	bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
	dim: (s: string) => `\x1b[2m${s}\x1b[22m`,
	italic: (s: string) => `\x1b[3m${s}\x1b[23m`,
	underline: (s: string) => `\x1b[4m${s}\x1b[24m`,
	inverse: (s: string) => `\x1b[7m${s}\x1b[27m`,
	strike: (s: string) => `\x1b[9m${s}\x1b[29m`,
	fgCyan: (s: string) => `\x1b[36m${s}\x1b[39m`,
	fgGreen: (s: string) => `\x1b[32m${s}\x1b[39m`,
	fgYellow: (s: string) => `\x1b[33m${s}\x1b[39m`,
	fgRed: (s: string) => `\x1b[31m${s}\x1b[39m`,
	fgGray: (s: string) => `\x1b[90m${s}\x1b[39m`,
	bgBlue: (s: string) => `\x1b[44m${s}\x1b[49m`,
	bgGray: (s: string) => `\x1b[40m${s}\x1b[49m`,
};

export function createAgyTheme(): ExtensionCommandContext["ui"]["theme"] {
	const theme = {
		fg(color: string, text: string): string {
			switch (color) {
				case "accent":
				case "toolTitle":
					return ANSI.fgCyan(text);
				case "success":
					return ANSI.fgGreen(text);
				case "warning":
					return ANSI.fgYellow(text);
				case "error":
					return ANSI.fgRed(text);
				case "border":
					return ANSI.fgGray(text);
				case "dim":
				case "muted":
					return ANSI.dim(text);
				case "text":
				default:
					return text;
			}
		},
		bg(color: string, text: string): string {
			if (color === "selectedBg" || color === "toolPendingBg") return ANSI.bgBlue(text);
			if (color === "userMessageBg") return ANSI.bgGray(text);
			return text;
		},
		bold: (text: string) => ANSI.bold(text),
		italic: (text: string) => ANSI.italic(text),
		dim: (text: string) => ANSI.dim(text),
		underline: (text: string) => ANSI.underline(text),
		inverse: (text: string) => ANSI.inverse(text),
		strikethrough: (text: string) => ANSI.strike(text),
	};
	return theme as unknown as ExtensionCommandContext["ui"]["theme"];
}

export function createAgyExtensionApi(options: {
	cwd: string;
	sessionManager?: Pick<AgySessionManager, "addPrivateEntry">;
	onAppendEntry?: (type: string, data: unknown) => Promise<void> | void;
	hostSignal?: AbortSignal;
}): { pi: ExtensionAPI; flushPendingWrites: () => Promise<void> } {
	let writeChain: Promise<void> = Promise.resolve();
	let writeError: unknown;

	const api = {
		appendEntry(type: string, data: unknown): void {
			const entry = {
				type: "custom",
				id: randomUUID(),
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: type,
				data,
			} as unknown as SessionEntry;
			options.sessionManager?.addPrivateEntry(entry);
			if (options.onAppendEntry) {
				const fn = options.onAppendEntry;
				writeChain = writeChain.then(
					() => Promise.resolve(fn(type, data)).catch((error: unknown) => {
						writeError ??= error;
					}),
				);
			}
		},
		async exec(
			command: string,
			args: string[],
			execOptions?: { cwd?: string; signal?: AbortSignal; timeout?: number },
		): Promise<{ stdout: string; stderr: string; code: number | null; killed: boolean }> {
			const signals = [execOptions?.signal, options.hostSignal].filter(
				(s): s is AbortSignal => Boolean(s),
			);
			const signal = signals.length > 1
				? AbortSignal.any(signals)
				: signals[0];
			if (signal?.aborted) {
				return { stdout: "", stderr: "", code: null, killed: true };
			}
			return new Promise((resolve) => {
				const child = spawn(command, args, {
					cwd: execOptions?.cwd ?? options.cwd,
					env: cleanChildEnv(process.env),
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					detached: process.platform !== "win32",
				});
				let stdout = "";
				let stderr = "";
				let killed = false;
				let settled = false;
				let killTimer: ReturnType<typeof setTimeout> | undefined;
				let timer: ReturnType<typeof setTimeout> | undefined;
				child.stdout?.setEncoding("utf8");
				child.stderr?.setEncoding("utf8");
				child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
				child.stderr?.on("data", (chunk: string) => { stderr += chunk; });

				const killGroup = (sig: NodeJS.Signals) => {
					if (process.platform !== "win32" && typeof child.pid === "number") {
						try {
							process.kill(-child.pid, sig);
							return;
						} catch {}
					}
					try { child.kill(sig); } catch {}
				};

				const finish = (value: { stdout: string; stderr: string; code: number | null; killed: boolean }) => {
					if (settled) return;
					settled = true;
					signal?.removeEventListener("abort", stopChild);
					if (timer) clearTimeout(timer);
					if (killTimer) clearTimeout(killTimer);
					resolve(value);
				};

				const stopChild = () => {
					if (settled || killed) return;
					killed = true;
					killGroup("SIGTERM");
					killTimer = setTimeout(() => {
						killGroup("SIGKILL");
						child.stdout?.destroy();
						child.stderr?.destroy();
						finish({ stdout, stderr, code: null, killed: true });
					}, DEFAULT_KILL_ESCALATION_MS);
					killTimer.unref?.();
				};

				signal?.addEventListener("abort", stopChild, { once: true });

				if (execOptions?.timeout && execOptions.timeout > 0) {
					timer = setTimeout(stopChild, execOptions.timeout);
					timer.unref?.();
				}

				child.once("error", (err) => {
					const detail = stderr || errorMessage(err);
					finish({ stdout, stderr: detail, code: 127, killed });
				});
				child.once("close", (code) => finish({ stdout, stderr, code, killed }));
			});
		},
		getAllTools(): Array<{ name: string }> {
			return [{ name: "bro_advisor" }, { name: "about_user" }];
		},
		getActiveTools(): string[] {
			return ["bro_advisor", "about_user"];
		},
	};

	return {
		pi: api as unknown as ExtensionAPI,
		flushPendingWrites: async () => {
			await writeChain;
			if (writeError !== undefined) {
				const err = writeError;
				writeError = undefined;
				throw err;
			}
		},
	};
}

function buildSelectComponent(
	title: string,
	options: readonly string[],
	theme: ExtensionCommandContext["ui"]["theme"],
	onPick: (choice: string | undefined) => void,
): Component {
	const items = options.map((opt) => ({ value: opt, label: opt }));
	const list = new SelectList(items, Math.min(12, Math.max(3, items.length)), getBroSelectListTheme());
	list.onSelect = (item) => onPick(item.value);
	list.onCancel = () => onPick(undefined);
	return {
		render(width: number): string[] {
			const inner = Math.max(1, width - 2);
			const border = (s: string) => theme.fg("border", s);
			const row = (content: string) => {
				const truncated = truncateToWidth(content, inner, "");
				return `${border("│")}${truncated}${" ".repeat(Math.max(0, inner - visibleWidth(truncated)))}${border("│")}`;
			};
			const rule = border(`├${"─".repeat(inner)}┤`);
			const titleLine = theme.fg("accent", theme.bold(title));
			const hintLine = theme.fg("dim", "↑/↓ move · Enter select · Esc cancel");
			const body = list.render(inner);
			return [
				border(`┌${"─".repeat(inner)}┐`),
				row(titleLine),
				rule,
				...body.map(row),
				rule,
				row(hintLine),
				border(`└${"─".repeat(inner)}┘`),
			];
		},
		invalidate() {
			list.invalidate();
		},
		handleInput(data: string) {
			if (matchesKey(data, "escape")) {
				onPick(undefined);
				return;
			}
			list.handleInput(data);
		},
	};
}

export type AgyTuiRunOptions = {
	cwd: string;
	sessionManager: AgySessionManager;
	onAppendEntry?: (type: string, data: unknown) => Promise<void> | void;
	initialEditorText?: string;
};

export async function runWithAgyTui<T>(
	fn: (ctx: ExtensionCommandContext, pi: ExtensionAPI) => Promise<T>,
	options: AgyTuiRunOptions,
): Promise<{ result: T; notifications: Array<{ message: string; level: string }> }> {
	const hostAbortController = new AbortController();
	const theme = createAgyTheme();
	const terminal = new ProcessTerminal();
	const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
	const notifications: Array<{ message: string; level: string }> = [];
	const { pi, flushPendingWrites } = createAgyExtensionApi({
		cwd: options.cwd,
		sessionManager: options.sessionManager,
		onAppendEntry: options.onAppendEntry,
		hostSignal: hostAbortController.signal,
	});
	let editorText = options.initialEditorText ?? "";
	const activeCloseHandlers = new Set<() => void>();

	const custom = async <R,>(
		factory: (
			tui: TUI,
			theme: ExtensionCommandContext["ui"]["theme"],
			keybindings: unknown,
			done: (result: R) => void,
		) => Component & { dispose?(): void },
		customOptions?: {
			overlay?: boolean;
			overlayOptions?: OverlayOptions;
			onHandle?: (handle: OverlayHandle) => void;
		},
	): Promise<R> => {
		if (hostAbortController.signal.aborted) {
			return undefined as unknown as R;
		}
		return new Promise<R>((resolve) => {
			let settled = false;
			let handle: OverlayHandle | undefined;
			let component: (Component & { dispose?(): void }) | undefined;

			const finish = (value: R) => {
				if (settled) return;
				settled = true;
				activeCloseHandlers.delete(abortFinish);
				try { handle?.hide?.(); } catch {}
				try { component?.dispose?.(); } catch {}
				tui.requestRender();
				resolve(value);
			};

			const abortFinish = () => finish(undefined as unknown as R);
			activeCloseHandlers.add(abortFinish);

			component = factory(tui as unknown as TUI, theme, {}, finish);
			handle = tui.showOverlay(component, customOptions?.overlayOptions ?? BRO_OVERLAY);
			customOptions?.onHandle?.(handle);
			tui.setFocus(component);
		});
	};

	const select = async (title: string, choices: string[]): Promise<string | undefined> => {
		if (!choices.length || hostAbortController.signal.aborted) return undefined;
		return custom<string | undefined>((_tui, uiTheme, _keys, done) =>
			buildSelectComponent(title, choices, uiTheme, done),
		);
	};

	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: options.cwd,
		sessionManager: options.sessionManager,
		waitForIdle: async () => {},
		model: undefined,
		modelRegistry: undefined,
		scopedModels: undefined,
		ui: {
			custom,
			select,
			notify(message: string, level = "info") {
				notifications.push({ message, level });
				try { tui.flash(message, 2500); } catch {}
			},
			getEditorText: () => editorText,
			setEditorText: (text: string) => { editorText = text; },
			theme,
		},
	} as unknown as ExtensionCommandContext;

	const onSignal = () => {
		hostAbortController.abort();
		for (const close of [...activeCloseHandlers]) close();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	let started = false;
	try {
		tui.start();
		started = true;
		const result = await fn(ctx, pi);
		await flushPendingWrites();
		return { result, notifications };
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		hostAbortController.abort();
		for (const close of [...activeCloseHandlers]) close();
		await flushPendingWrites().catch(() => undefined);
		if (started) {
			tui.stop({ preserveScreen: true });
		}
	}
}
