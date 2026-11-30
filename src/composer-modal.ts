import { stripVTControlCharacters } from "node:util";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Input, Markdown, matchesKey, wrapTextWithAnsi, type Focusable } from "@earendil-works/pi-tui";
import { BRO_OVERLAY, broOverlayArea, formatNotice, modalHeight, renderFrame, runningHint, Scroller, type Area, type NoticeTone, type Theme, type TuiLike } from "./modal-kit.ts";
import type { BroMouseEvent, BroMouseResult } from "./ui-capabilities.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧"] as const;

function runningSpinner(progressText: string): { frame: string; elapsed: string } {
	const match = /( · ([0-9]+)s)$/.exec(progressText);
	const seconds = match ? Number.parseInt(match[2]!, 10) : 0;
	return { frame: SPINNER[seconds % SPINNER.length]!, elapsed: match ? match[1]! : "" };
}

export class ComposerModal implements Focusable {
	private _focused = false;
	private readonly markdown = new Markdown("", 0, 0, getMarkdownTheme());
	private readonly input = new Input();
	private noticeText = "";
	private noticeTone: NoticeTone = "info";
	private rawArea: Area | undefined;
	// Follows the newest text until the reader scrolls up; scrolling back to the end follows again.
	private readonly scroller = new Scroller(
		() => {
			this.noticeText = "";
			this.tui.requestRender();
		},
		{ followEnd: true },
	);
	private running = false;
	private progressText = "";
	private pendingSummary: string | undefined;
	private trailingMode?: { label: string; emphasized: boolean };
	private model = "";
	private customMode = "";
	private disposed = false;
	onInput?: () => void;
	onKey?: (data: string) => boolean;
	private suggestions = "";

	setSuggestions(text: string): void {
		this.suggestions = text;
		this.tui.requestRender();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	constructor(
		private readonly tui: TuiLike,
		private readonly theme: Theme,
		private readonly onClose: () => void,
		private readonly onSubmit: (value: string) => void,
		private readonly onDispose: () => void,
		private readonly appearance: { title?: string; commands?: string; inputLabel?: string; idleHint?: string | (() => string) } = {},
	) {
		this.input.onSubmit = (value) => {
			if (!this.running) this.onSubmit(value);
		};
	}

	// Keeps the reader's place; the scroller clamps when the text shrinks (e.g. /clear).
	setText(text: string): void {
		this.pendingSummary = undefined;
		this.markdown.setText(text);
		this.tui.requestRender();
	}

	/** Start at the top of a static or single-document view. */
	scrollToStart(): void {
		this.scroller.toStart();
		this.tui.requestRender();
	}

	/** Show the newest text and keep following it while a reply streams. */
	scrollToEnd(): void {
		this.scroller.toEnd();
		this.tui.requestRender();
	}

	get notice(): string {
		return this.noticeText;
	}

	set notice(notice: string) {
		this.setNotice(notice);
	}

	setNotice(notice: string, tone: NoticeTone = "info"): void {
		if (this.disposed) return;
		this.noticeText = notice;
		this.noticeTone = tone;
		this.tui.requestRender();
	}

	setRunning(running: boolean): void {
		this.running = running;
		if (!running) {
			this.progressText = "";
			this.pendingSummary = undefined;
		}
		this.tui.requestRender();
	}

	/** Ephemeral in-body acknowledgment shown while running until streamed output arrives. */
	setPending(summary: string | undefined): void {
		if (this.disposed) return;
		this.pendingSummary = summary
			? stripVTControlCharacters(summary).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim() || undefined
			: undefined;
		this.tui.requestRender();
	}

	/** Ephemeral in-flight status; never enters the thread or clipboard. */
	setProgress(text: string): void {
		if (this.disposed || !this.running) return;
		this.progressText = text;
		this.tui.requestRender();
	}

	setModel(model: string): void {
		this.model = model;
		this.tui.requestRender();
	}

	setTrailingMode(label: string, emphasized = false): void {
		this.trailingMode = { label, emphasized };
		this.tui.requestRender();
	}

	setCustomMode(label: string): void {
		this.customMode = label;
		this.tui.requestRender();
	}

	clearComposer(): void {
		this.input.setValue("");
		this.tui.requestRender();
	}

	getComposerText(): string {
		return this.input.getValue();
	}

	setComposerText(text: string): void {
		this.input.setValue(text);
		(this.input as unknown as { cursor: number }).cursor = text.length;
		this.tui.requestRender();
	}

	invalidate(): void {
		this.markdown.invalidate();
		this.input.invalidate();
	}

	handleMouse(event: BroMouseEvent): BroMouseResult {
		return this.scroller.handleMouse(event);
	}

	handleInput(data: string): void {
		if (this.onKey?.(data)) return;
		if (matchesKey(data, "escape")) {
			this.onClose();
			return;
		}
		if (this.scroller.handleKey(data, this.rawArea)) return;
		this.input.handleInput(data);
		this.onInput?.();
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - 2);
		const height = modalHeight(this.tui, BRO_OVERLAY, 34);
		this.rawArea = broOverlayArea(this.tui, width, height);
		const spinner = runningSpinner(this.progressText);
		const styledRunningHint = () => {
			const raw = runningHint(this.progressText || "Bro is thinking…", inner, [
				" · Esc close (stops reply)", " · Esc close",
			]);
			const split = raw.indexOf(" · Esc close");
			if (split < 0) return this.theme.fg("accent", this.theme.bold(raw));
			return this.theme.fg("accent", this.theme.bold(raw.slice(0, split))) + this.theme.fg("dim", raw.slice(split));
		};
		return renderFrame(this.theme, width, height, {
			header: () => {
				const scroll = this.scroller.indicator();
				const model = this.model ? this.theme.fg("dim", ` · ${this.model}`) : "";
				const mode = this.customMode
					? this.theme.fg("dim", this.customMode)
					: this.trailingMode
						? this.theme.fg("dim", " · ") + (this.trailingMode.emphasized ? this.theme.fg("accent", this.theme.bold(this.trailingMode.label)) : this.theme.fg("dim", this.trailingMode.label))
						: "";
				const title = this.theme.fg("accent", this.theme.bold(this.appearance.title ?? "Bro"));
				const status = this.running
					? this.theme.fg("dim", " · ") + this.theme.fg("accent", this.theme.bold(`${spinner.frame} Working${spinner.elapsed}`))
					: "";
				// A leading label stays visible when the title and model must be truncated.
				const header = this.customMode ? `${mode} · ${title}${status}${model}` : title + status + model + mode;
				return header + this.theme.fg("dim", scroll ? ` · ${scroll}` : "");
			},
			body: (rows, innerWidth) => {
				if (this.running && this.pendingSummary) {
					const statusLine = `${spinner.frame} ${this.progressText || "Working…"}`;
					const pending = [
						"",
						...wrapTextWithAnsi(this.theme.fg("accent", this.theme.bold(`▸ Running  ${this.pendingSummary}`)), innerWidth),
						"",
						...wrapTextWithAnsi(this.theme.fg("accent", statusLine), innerWidth),
						"",
						...wrapTextWithAnsi(this.theme.fg("dim", "Esc to cancel · previous result is kept if cancelled"), innerWidth),
					];
					return pending.slice(0, rows);
				}
				return this.scroller.view(this.markdown.render(innerWidth), rows);
			},
			// The frame drops lines from the top when space runs out, so the composer goes last.
			footer: [
				...(this.appearance.commands ? wrapTextWithAnsi(this.appearance.commands, inner) : []),
				...(this.suggestions ? wrapTextWithAnsi(this.theme.fg("accent", this.suggestions), inner) : []),
				this.running
					? this.theme.fg("accent", this.theme.bold(`${spinner.frame} Running… (Esc to cancel)`))
					: this.theme.fg("accent", this.theme.bold(this.appearance.inputLabel ?? "Your message")),
				this.input.render(inner)[0] ?? "",
			],
			notice: this.noticeText ? formatNotice(this.theme, this.noticeText, this.noticeTone) : undefined,
			// A tool label may be long. Preserve the elapsed seconds and Esc
			// on one line; shorten only the stage so transcript height stays put.
			hints: this.running
				? styledRunningHint()
				: (typeof this.appearance.idleHint === "function" ? this.appearance.idleHint() : this.appearance.idleHint ?? "Enter send · Esc close"),
			hintsStyled: this.running,
		});
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.onDispose();
	}
}
