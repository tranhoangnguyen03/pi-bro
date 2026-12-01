import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

// @ts-ignore Shared JavaScript test harness.
import { bro, buildDir } from "./test-build.mjs";
const {
	default: registerBro,
	appendShowTurn,
	buildShowViewerHtml,
	openShowModal,
	parseShowComposerCommand,
	parseShowReply,
	sessionShowHtmlPath,
	sessionShowSlug,
	showHtmlDirectory,
	writeShowViewer,
} = bro;

test("parseShowReply parses multi-view fences structurally with headings, titles, and nested blocks", () => {
	const reply = [
		"Auth redirects through the login handler.",
		"",
		"### Login Sequence",
		"```mermaid",
		"sequenceDiagram",
		"  Browser->>API: GET /login",
		"```",
		"",
		'```svg title="Card Grid"',
		'<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
		"```",
		"",
		"### Before / After",
		"````html",
		"<div>",
		"  <!-- nested fence example:",
		"  ```",
		"  ignored",
		"  ```",
		"  -->",
		"</div>",
		"````",
		"",
		"```diff",
		"- old()",
		"+ new()",
		"```",
	].join("\n");

	const parsed = parseShowReply(reply);
	assert.equal(parsed.views.length, 3);
	assert.deepEqual(parsed.views.map((v: any) => ({ kind: v.kind, title: v.title })), [
		{ kind: "mermaid", title: "Login Sequence" },
		{ kind: "svg", title: "Card Grid" },
		{ kind: "html", title: "Before / After" },
	]);
	assert.match(parsed.views[2].source, /ignored/, "nested triple-backtick inside 4-backtick fence must stay inside view");
	assert.match(parsed.summary, /Auth redirects through the login handler\./);
	assert.match(parsed.summary, /```diff\n- old\(\)\n\+ new\(\)\n```/, "non-visual fences stay in terminal summary");
	assert.doesNotMatch(parsed.summary, /### Login Sequence/, "heading consumed as view title is removed from summary");
});

test("parseShowReply ignores headings inside fences and handles prose-only replies", () => {
	const prose = "### Topic\n\n- Point A\n- Point B";
	const parsedProse = parseShowReply(prose);
	assert.deepEqual(parsedProse.views, []);
	assert.equal(parsedProse.summary, prose);

	const insideFence = "```md\n### Not a view title\n```\n\n```mermaid\nflowchart LR\n  A-->B\n```";
	const parsed = parseShowReply(insideFence);
	assert.equal(parsed.views.length, 1);
	assert.equal(parsed.views[0].title, "View 1");

	const sharpHeadings = "## C#\n```mermaid\nflowchart LR\n  A-->B\n```\n\n### F# ##\n```mermaid\nflowchart LR\n  C-->D\n```";
	const parsedSharp = parseShowReply(sharpHeadings);
	assert.deepEqual(parsedSharp.views.map((v: any) => v.title), ["C#", "F#"]);
});

test("parseShowComposerCommand handles slash commands, free-text, and empty Enter", () => {
	assert.deepEqual(parseShowComposerCommand("", false), { kind: "start" });
	assert.deepEqual(parseShowComposerCommand("", true), { kind: "retry" });
	assert.deepEqual(parseShowComposerCommand("/open", true), { kind: "open" });
	assert.deepEqual(parseShowComposerCommand("/retry", true), { kind: "retry" });
	assert.deepEqual(parseShowComposerCommand("/copy", true), { kind: "copy" });
	assert.deepEqual(parseShowComposerCommand("/clear", true), { kind: "clear" });
	assert.deepEqual(parseShowComposerCommand("/help", false), { kind: "help" });
	assert.deepEqual(parseShowComposerCommand("/refresh 3 Auth  Flow", true), { kind: "refresh", turns: 3, steering: "Auth  Flow" });
	assert.deepEqual(parseShowComposerCommand("/refresh", true), { kind: "refresh", turns: undefined, steering: "" });
	assert.deepEqual(parseShowComposerCommand("only show errors", true), { kind: "follow-up", text: "only show errors" });
	assert.equal(parseShowComposerCommand("/open extra", true).kind, "invalid");
	assert.equal(parseShowComposerCommand("/refresh 0", true).kind, "invalid");
	assert.equal(parseShowComposerCommand("/unknown", true).kind, "invalid");
});

test("appendShowTurn records viewTitles from bounded views and preserves previousViews", () => {
	const thread: any = { turns: [], currentViews: [] };
	const huge = "x".repeat(110_000);
	appendShowTurn(thread, "first", {
		summary: "Summary",
		views: [
			{ kind: "html", title: "Kept", source: huge },
			{ kind: "html", title: "Dropped", source: huge },
		],
	});
	assert.deepEqual(thread.turns[0].viewTitles, ["Kept"]);
	assert.deepEqual(thread.currentViews.map((v: any) => v.title), ["Kept"]);
	assert.deepEqual(thread.previousViews, []);
});

test("viewer HTML isolates HTML/SVG in sandboxed srcdoc iframes, uses safe JSON embedding, and handles hostile </script>", async () => {
	const hostileTitle = '</script><script>alert("xss")</script>';
	const hostileHtml = '<div onclick="alert(1)">Hi</div><script>window.pwn=1</script></script>';
	const html = await buildShowViewerHtml(
		[
			{ kind: "mermaid", title: "Flow", source: "flowchart TD\n  A --> B" },
			{ kind: "html", title: hostileTitle, source: hostileHtml },
			{ kind: "svg", title: "Vector", source: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="8"/></svg>' },
		],
		hostileTitle,
	);

	// Strict CSP with hashed scripts only, no unsafe-inline script-src.
	assert.match(html, /Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'sha256-[^']+' 'sha256-[^']+'"/);
	// Mermaid init uses startOnLoad: false and securityLevel: "strict".
	assert.match(html, /startOnLoad:\s*false/);
	assert.match(html, /securityLevel:\s*"strict"/);
	// HTML/SVG views use empty sandbox iframe srcdoc; renderSeq increments unconditionally on tab switch.
	assert.match(html, /iframe\.setAttribute\("sandbox",\s*""\)/);
	assert.match(html, /iframe\.srcdoc\s*=\s*iframeDoc/);
	assert.match(html, /async function renderActive\(\)\s*\{\s*const currentSeq = \+\+renderSeq;/);
	// View data is embedded in <script type="application/json" id="bro-views"> with < escaped as \u003c.
	const jsonBlock = /<script type="application\/json" id="bro-views">([\s\S]*?)<\/script>/.exec(html);
	assert.ok(jsonBlock, "embedded JSON script tag must exist");
	assert.doesNotMatch(jsonBlock[1]!, /<\/script/i, "raw </script> must never appear inside JSON script tag");
	assert.match(jsonBlock[1]!, /\\u003c\/script\\u003e/i);
	const decoded = JSON.parse(jsonBlock[1]!);
	assert.equal(decoded.title, hostileTitle);
	assert.equal(decoded.views[1].source, hostileHtml);
});

test("writeShowViewer uses session-scoped stable paths so concurrent sessions never collide", async () => {
	const pathA1 = await writeShowViewer([{ kind: "html", title: "A1", source: "<div>A1</div>" }], { sessionKey: "session-alpha" });
	const pathB = await writeShowViewer([{ kind: "html", title: "B1", source: "<div>B1</div>" }], { sessionKey: "session-beta" });
	const pathA2 = await writeShowViewer([{ kind: "html", title: "A2", source: "<div>A2</div>" }], { sessionKey: "session-alpha" });

	assert.ok(pathA1.startsWith(showHtmlDirectory()));
	assert.equal(pathA1, pathA2, "updates in the same session overwrite the same stable file for browser reload");
	assert.notEqual(pathA1, pathB, "different sessions get distinct files");
	assert.ok(existsSync(pathB), "updating session A must not delete session B's open visual");
	assert.match(readFileSync(pathA2, "utf8"), /A2/);
	assert.match(readFileSync(pathB, "utf8"), /B1/);
});

test("top-level /bro show workflow: cold start, initial run, free-text follow-up without shortcut collision, retry, refresh, and Ctrl+O", async () => {
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme();
	const bin = join(buildDir, "bin-show");
	mkdirSync(bin, { recursive: true });
	const calls = join(buildDir, "calls-show.jsonl");
	const replyFile = join(buildDir, "reply-show.txt");
	const openedPath = join(buildDir, "opened-show-path");

	if (process.platform !== "win32") {
		writeFileSync(
			join(bin, process.platform === "darwin" ? "open" : "xdg-open"),
			`#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(openedPath)}, process.argv[2]);\n`,
			{ mode: 0o755 },
		);
	}
	writeFileSync(
		replyFile,
		'Auth flow summary.\n\n```mermaid title="Auth Flow"\nflowchart LR\n  User-->API\n```',
	);
	writeFileSync(
		join(bin, "agy"),
		`#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const response = fs.readFileSync(${JSON.stringify(replyFile)}, 'utf8');
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }));
`,
		{ mode: 0o755 },
	);

	const originalPath = process.env.PATH;
	process.env.PATH = `${bin}:${originalPath}`;
	let modal: any;
	let command: any;
	let branchMessages: any[] = [{ type: "message", message: { role: "user", content: "ORIGINAL_SESSION_TURN" } }];

	const ctx: any = {
		mode: "tui",
		cwd: buildDir,
		sessionManager: {
			getBranch: () => branchMessages,
			getSessionFile: () => join(buildDir, "session-one.jsonl"),
		},
		ui: {
			notify() {},
			custom: async (factory: any) => {
				modal = factory(
					{ mode: "fullscreen", terminal: { rows: 40 }, requestRender() {} },
					{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
					{},
					() => {},
				);
			},
		},
	};

	const prompts = () => readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line).at(-1));
	const rendered = () => modal.render(140).join("\n");
	const settled = async () => {
		await new Promise<void>((resolve, reject) => {
			const deadline = Date.now() + 5000;
			const poll = () => {
				if (!modal.running) return resolve();
				if (Date.now() > deadline) return reject(new Error("modal did not settle"));
				setTimeout(poll, 10);
			};
			poll();
		});
	};

	try {
		await registerBro({
			on() {},
			appendEntry() {},
			registerTool() {},
			registerCommand(_name: string, def: any) { command = def; },
		});

		// 1. Cold-start bare /bro show makes zero model calls and shows help.
		await command.handler("show", ctx);
		assert.equal(existsSync(calls), false, "bare /bro show on cold start must not call backend");
		assert.match(rendered(), /Show · Visual Explainer/);
		modal.dispose();

		// 2. /bro show 1 Keep My Steering runs immediately.
		await command.handler("show 1 Keep My Steering", ctx);
		await settled();
		assert.equal(prompts().length, 1);
		assert.match(prompts()[0], /Keep My Steering/);
		assert.match(prompts()[0], /ORIGINAL_SESSION_TURN/);
		assert.match(rendered(), /Auth flow summary/);
		assert.match(rendered(), /Auth Flow/);

		// 3. Bare single letters ('o', 'r', 'c') type into composer instead of triggering shortcuts.
		modal.handleInput("o");
		modal.handleInput("nly show errors");
		assert.equal(modal.getComposerText(), "only show errors");
		assert.equal(existsSync(openedPath), false, "typing 'o' must not open browser");

		// 4. Submit follow-up returning prose-only: retains previous visual so Ctrl+O still opens it.
		writeFileSync(replyFile, "Only error path is timeout -> retry.");
		modal.handleInput("\r");
		await settled();
		assert.equal(prompts().length, 2);
		assert.match(prompts()[1], /Follow-up refinement request/);
		assert.match(prompts()[1], /only show errors/);
		if (process.platform !== "win32") {
			modal.handleInput("\x0f"); // Ctrl+O
			assert.ok(existsSync(openedPath), "Ctrl+O opens retained visual after prose-only follow-up");
			assert.match(readFileSync(readFileSync(openedPath, "utf8"), "utf8"), /Auth Flow/);
		}

		// 5. /retry reuses already-captured transcript even if main session changed; /refresh recaptures.
		branchMessages = [{ type: "message", message: { role: "user", content: "NEWER_SESSION_TURN" } }];
		modal.setComposerText("/retry");
		modal.handleInput("\r");
		await settled();
		assert.match(prompts()[2], /ORIGINAL_SESSION_TURN/, "/retry must reuse captured transcript");
		assert.doesNotMatch(prompts()[2], /NEWER_SESSION_TURN/);

		modal.setComposerText("/refresh 1 Fresh Focus");
		modal.handleInput("\r");
		await settled();
		assert.match(prompts()[3], /NEWER_SESSION_TURN/, "/refresh must recapture main session");
		assert.match(prompts()[3], /Fresh Focus/);
	} finally {
		modal?.dispose();
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(showHtmlDirectory(), { recursive: true, force: true });
	}
});

test("follow-up /retry uses pre-turn views snapshot, forked sessions get distinct HTML paths, and /clear or prose-only /refresh removes stale HTML", async () => {
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme();
	const bin = join(buildDir, "bin-show-retry");
	mkdirSync(bin, { recursive: true });
	const calls = join(buildDir, "calls-show-retry.jsonl");
	const replyFile = join(buildDir, "reply-show-retry.txt");
	writeFileSync(
		join(bin, "agy"),
		`#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
const response = fs.readFileSync(${JSON.stringify(replyFile)}, 'utf8');
console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response } }));
`,
		{ mode: 0o755 },
	);

	const originalPath = process.env.PATH;
	process.env.PATH = `${bin}:${originalPath}`;
	let modal: any;
	const prompts = () => readFileSync(calls, "utf8").trim().split("\n").map((line) => JSON.parse(line).at(-1));
	const settled = async () => {
		await new Promise<void>((resolve, reject) => {
			const deadline = Date.now() + 5000;
			const poll = () => {
				if (!modal.running) return resolve();
				if (Date.now() > deadline) return reject(new Error("modal did not settle"));
				setTimeout(poll, 10);
			};
			poll();
		});
	};

	const makeCtx = (sessionFile: string): any => ({
		mode: "tui",
		cwd: buildDir,
		sessionManager: {
			getBranch: () => [{ type: "message", message: { role: "user", content: "SESSION_TURN" } }],
			getSessionFile: () => sessionFile,
		},
		ui: {
			notify() {},
			custom: async (factory: any) => {
				modal = factory(
					{ mode: "fullscreen", terminal: { rows: 40 }, requestRender() {} },
					{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
					{},
					() => {},
				);
			},
		},
	});

	const sessionA = join(buildDir, "session-a.jsonl");
	const sessionB = join(buildDir, "session-b.jsonl");
	const pathA = sessionShowHtmlPath(sessionShowSlug(sessionA));
	const pathB = sessionShowHtmlPath(sessionShowSlug(sessionB));

	try {
		const thread: any = { turns: [], currentViews: [] };
		writeFileSync(replyFile, 'Initial summary.\n\n```mermaid title="View V1"\nflowchart LR\n  A-->B\n```');
		await openShowModal(makeCtx(sessionA), thread, { turns: 1, steering: "start" });
		await settled();
		assert.ok(existsSync(pathA));

		// Follow-up updates views from V1 -> V2.
		writeFileSync(replyFile, 'Updated summary.\n\n```mermaid title="View V2"\nflowchart LR\n  B-->C\n```');
		modal.setComposerText("refine to v2");
		modal.handleInput("\r");
		await settled();
		assert.equal(thread.currentViews[0].title, "View V2");
		assert.equal(thread.previousViews[0].title, "View V1");
		assert.match(modal.notice, /Visual updated/);

		// /retry on the follow-up must send pre-turn V1 (not post-turn V2) and restore V1 on prose-only retry.
		writeFileSync(replyFile, "Prose-only clarification with no new views.");
		modal.setComposerText("/retry");
		modal.handleInput("\r");
		await settled();
		const retryPrompt = prompts().at(-1)!;
		assert.match(retryPrompt, /View V1/, "follow-up /retry must pass pre-turn views");
		assert.doesNotMatch(retryPrompt, /View V2/, "follow-up /retry must not pass post-turn views");
		assert.equal(thread.currentViews[0].title, "View V1", "prose-only retry restores pre-turn views");
		assert.doesNotMatch(modal.notice, /Visual updated/, "prose-only retry must not claim visual updated");

		// Prose-only /refresh removes the stale HTML file.
		writeFileSync(replyFile, "Pure prose outline.");
		modal.setComposerText("/refresh 1");
		modal.handleInput("\r");
		await settled();
		assert.equal(existsSync(pathA), false, "prose-only /refresh must remove stale HTML file");

		// Redraw a view, then /clear must remove the HTML file.
		writeFileSync(replyFile, 'Back.\n\n```html title="Card"\n<div>ok</div>\n```');
		modal.setComposerText("/refresh 1");
		modal.handleInput("\r");
		await settled();
		assert.ok(existsSync(pathA));
		modal.setComposerText("/clear");
		modal.handleInput("\r");
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(existsSync(pathA), false, "/clear must remove session HTML file");
		modal.dispose();

		// Forked session inheriting thread.sessionKey from sessionA derives a distinct path from sessionB.
		const forkedThread: any = {
			sessionKey: sessionShowSlug(sessionA),
			transcript: { text: '## user\n"hi"', label: "last 1 turn · conversation only" },
			turns: [{ request: "start", summary: "s", viewTitles: ["Forked"] }],
			currentViews: [{ kind: "html", title: "Forked", source: "<div>fork</div>" }],
		};
		await openShowModal(makeCtx(sessionB), forkedThread);
		assert.equal(forkedThread.sessionKey, sessionShowSlug(sessionB));
		assert.ok(existsSync(pathB), "forked session writes to its own session-scoped path");
		assert.equal(existsSync(pathA), false, "forked session must not touch parent session's HTML path");
	} finally {
		modal?.dispose();
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(showHtmlDirectory(), { recursive: true, force: true });
	}
});
