import { spawn } from "node:child_process";
import {
	getNativeClipboard,
	type MarkdownTheme,
	type SelectListTheme,
	type SettingsListTheme,
} from "@earendil-works/pi-tui";

export type PiUiExports = {
	getMarkdownTheme?: () => MarkdownTheme;
	getSelectListTheme?: () => SelectListTheme;
	getSettingsListTheme?: () => SettingsListTheme;
	copyToClipboard?: (text: string) => Promise<void>;
};

let piUi: PiUiExports | undefined;

/** Register host UI theme/clipboard providers (called by Pi entrypoint at startup). */
export function configureBroUiHost(host: PiUiExports): void {
	piUi = host;
}

const bold = (s: string) => `\x1b[1m${s}\x1b[22m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const italic = (s: string) => `\x1b[3m${s}\x1b[23m`;
const underline = (s: string) => `\x1b[4m${s}\x1b[24m`;
const strike = (s: string) => `\x1b[9m${s}\x1b[29m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[39m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[39m`;
const green = (s: string) => `\x1b[32m${s}\x1b[39m`;

const standaloneMarkdownTheme: MarkdownTheme = {
	heading: (t) => bold(cyan(t)),
	link: (t) => underline(cyan(t)),
	linkUrl: (t) => dim(t),
	code: (t) => yellow(t),
	codeBlock: (t) => green(t),
	codeBlockBorder: (t) => dim(t),
	quote: (t) => italic(dim(t)),
	quoteBorder: (t) => dim(t),
	hr: (t) => dim(t),
	listBullet: (t) => cyan(t),
	bold,
	italic,
	strikethrough: strike,
	underline,
};

const standaloneSelectListTheme: SelectListTheme = {
	selectedPrefix: (t) => cyan(t),
	selectedText: (t) => bold(cyan(t)),
	description: (t) => dim(t),
	scrollInfo: (t) => dim(t),
	noMatch: (t) => dim(t),
};

const standaloneSettingsListTheme: SettingsListTheme = {
	label: (t, selected) => (selected ? bold(cyan(t)) : t),
	value: (t, selected) => (selected ? green(t) : dim(t)),
	description: (t) => dim(t),
	cursor: cyan("› "),
	hint: (t) => dim(t),
};

export function getBroMarkdownTheme(): MarkdownTheme {
	return piUi?.getMarkdownTheme ? piUi.getMarkdownTheme() : standaloneMarkdownTheme;
}

export function getBroSelectListTheme(): SelectListTheme {
	return piUi?.getSelectListTheme ? piUi.getSelectListTheme() : standaloneSelectListTheme;
}

export function getBroSettingsListTheme(): SettingsListTheme {
	return piUi?.getSettingsListTheme ? piUi.getSettingsListTheme() : standaloneSettingsListTheme;
}

function runClipboardCommand(cmd: string, args: string[], text: string): Promise<boolean> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};
		try {
			const child = spawn(cmd, args, { cwd: "/", stdio: ["pipe", "ignore", "ignore"] });
			const timer = setTimeout(() => {
				try { child.kill("SIGKILL"); } catch {}
				done(false);
			}, 3_000);
			timer.unref?.();
			child.once("error", () => {
				clearTimeout(timer);
				done(false);
			});
			child.once("close", (code) => {
				clearTimeout(timer);
				done(code === 0);
			});
			child.stdin?.once("error", () => {});
			child.stdin?.end(text);
		} catch {
			done(false);
		}
	});
}

function writeOsc52(text: string): boolean {
	const MAX_OSC52_BYTES = 100_000;
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength > MAX_OSC52_BYTES || !process.stdout.isTTY) return false;
	const seq = `\x1b]52;c;${buf.toString("base64")}\x07`;
	const wrapped = process.env.TMUX ? `\x1bPtmux;\x1b${seq}\x1b\\` : seq;
	process.stdout.write(wrapped);
	return true;
}

export async function copyBroText(
	text: string,
	overrides?: {
		nativeClipboard?: { setText?: (value: string) => Promise<void> };
		runCommand?: (cmd: string, args: string[], value: string) => Promise<boolean>;
	},
): Promise<void> {
	if (piUi?.copyToClipboard) {
		return piUi.copyToClipboard(text);
	}
	const remoteOsc52 = Boolean(
		process.env.SSH_CONNECTION || process.env.SSH_TTY || process.env.PI_CLIPBOARD_OSC52 === "1",
	);
	if (remoteOsc52 && writeOsc52(text)) return;

	if (process.platform !== "linux" || overrides?.nativeClipboard) {
		try {
			const native = overrides?.nativeClipboard ?? getNativeClipboard();
			if (native?.setText) {
				await native.setText(text);
				return;
			}
		} catch {
			// Fall back to OS clipboard binaries below.
		}
	}

	const runCmd = overrides?.runCommand ?? runClipboardCommand;
	const candidates: Array<[string, string[]]> =
		process.platform === "darwin"
			? [["pbcopy", []]]
			: process.platform === "win32"
				? [["clip", []]]
				: [
					...(process.env.TERMUX_VERSION ? [["termux-clipboard-set", []] as [string, string[]]] : []),
					...(process.env.WAYLAND_DISPLAY ? [["wl-copy", ["-t", "text/plain"]] as [string, string[]]] : []),
					["xclip", ["-selection", "clipboard"]],
					["xsel", ["--clipboard", "--input"]],
				];

	for (const [cmd, args] of candidates) {
		if (await runCmd(cmd, args, text)) return;
	}
	if (writeOsc52(text)) return;
	throw new Error("No working clipboard backend found on this system.");
}
