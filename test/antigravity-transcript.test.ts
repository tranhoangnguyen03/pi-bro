import "../src/antigravity/env-agy.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildAdvisorSnapshotFromInput, isAgyAdvisorToolCall } from "../src/advisor-core.ts";
import { buildOverthinkSerializedPrompt } from "../src/antigravity/overthink.ts";
import {
	appendPrivateEntry,
	isValidConversationId,
	listLiveSessions,
	readLiveSession,
	readPrivateEntries,
	readRegularFileNoFollow,
	upsertLiveSession,
	withFileLock,
} from "../src/antigravity/session-store.ts";
import { createAgySessionManager, parseAgyTranscriptText, readAgyTranscript } from "../src/antigravity/transcript.ts";
import { cleanChildEnv } from "../src/backends/cli-process.ts";
import { convertToLlm } from "../src/convert-llm.ts";
import { captureElevateContext } from "../src/elevate-engine.ts";
import { latestCompletedAssistantText } from "../src/last-assistant.ts";
import { buildOverthinkReviewContext, overthinkContextPosition } from "../src/overthink-state.ts";
import { captureShowTranscript } from "../src/show.ts";
import { copyBroText } from "../src/ui-host.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

function withTempAgyEnv<T>(fn: (dirs: { root: string; shared: string; state: string }) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "agy-bro-transcript-"));
	const shared = join(root, "shared");
	const state = join(root, "state");
	const prevShared = process.env.PI_CODING_AGENT_DIR;
	const prevState = process.env.PI_BRO_AGY_DIR;
	process.env.PI_CODING_AGENT_DIR = shared;
	process.env.PI_BRO_AGY_DIR = state;
	return fn({ root, shared, state }).finally(() => {
		if (prevShared === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevShared;
		if (prevState === undefined) delete process.env.PI_BRO_AGY_DIR;
		else process.env.PI_BRO_AGY_DIR = prevState;
		rmSync(root, { recursive: true, force: true });
	});
}

test("parseAgyTranscriptText maps all 6 AGY step types and excludes CANCELED drafts across Show and Elevate", () => {
	const jsonl = [
		JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-10T00:00:00Z", content: "System scaffolding" }),
		JSON.stringify({ step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-10T00:00:01Z", content: "Check the two config files" }),
		JSON.stringify({ step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-10T00:00:02Z", content: "Checkpoint snapshot" }),
		// Both explanatory text AND parallel tool_calls -> MUST have stopReason: "toolUse", never "stop".
		JSON.stringify({
			step_index: 3,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			model: "gemini-3.7-pro",
			created_at: "2026-12-10T00:00:03Z",
			thinking: "internal reasoning should not leak",
			content: "I will read both files now.",
			tool_calls: [
				{ name: "read_file", args: { Path: "a.ts" } },
				{ name: "read_file", args: { Path: "b.ts" } },
			],
		}),
		// Both empty AND non-empty RUNNING stubs must be ignored and must not consume a pending toolCall id.
		JSON.stringify({ step_index: 4, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T00:00:04Z", content: "   " }),
		JSON.stringify({ step_index: 4, type: "GENERIC", status: "RUNNING", created_at: "2026-12-10T00:00:04.500Z", content: "Partial streaming output..." }),
		JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", created_at: "2026-12-10T00:00:05Z", content: "contents of a.ts" }),
		JSON.stringify({ step_index: 6, type: "GENERIC", status: "ERROR", created_at: "2026-12-10T00:00:06Z", error: "ENOENT", content: "missing b.ts" }),
		// Unmatched GENERIC falls back cleanly.
		JSON.stringify({ step_index: 7, type: "GENERIC", status: "INVALID", created_at: "2026-12-10T00:00:07Z", output: "bad call" }),
		// Canceled planner draft must not count as latestCompletedAssistantText or leak into Show/Elevate.
		JSON.stringify({ step_index: 8, type: "PLANNER_RESPONSE", status: "CANCELED", created_at: "2026-12-10T00:00:08Z", content: "Half written answer" }),
		// Error message step maps to error assistant message.
		JSON.stringify({ step_index: 9, type: "ERROR_MESSAGE", status: "ERROR", created_at: "2026-12-10T00:00:09Z", error: "Temporary quota issue" }),
		// Final settled answer.
		JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3.7-pro", created_at: "2026-12-10T00:00:10Z", content: "Here is the verified summary." }),
	].join("\n");

	const entries = parseAgyTranscriptText(jsonl);
	assert.equal(entries.length, 8);

	// SYSTEM_MESSAGE & CHECKPOINT skipped; index 0 is USER_INPUT.
	const user = entries[0] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal(user.message.role, "user");

	const assistantToolTurn = entries[1] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal(assistantToolTurn.message.role, "assistant");
	assert.equal((assistantToolTurn.message as { stopReason: string }).stopReason, "toolUse");
	assert.equal(assistantToolTurn.message.content.length, 3);

	const res1 = entries[2] as Extract<(typeof entries)[number], { type: "message" }>;
	const res2 = entries[3] as Extract<(typeof entries)[number], { type: "message" }>;
	const res3 = entries[4] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal(res1.message.role, "toolResult");
	assert.equal((res1.message as { toolCallId: string }).toolCallId, "agy_tc_1_3_0");
	assert.equal((res1.message as { toolName: string }).toolName, "read_file");
	assert.equal((res1.message as { isError: boolean }).isError, false);

	const res2Msg = res2.message as { toolCallId: string; isError: boolean; content: Array<{ text: string }> };
	assert.equal(res2Msg.toolCallId, "agy_tc_2_3_1");
	assert.equal(res2Msg.isError, true);
	assert.match(res2Msg.content[0]!.text, /Error: ENOENT/);

	assert.match((res3.message as { toolCallId: string }).toolCallId, /^agy_tc_unmatched_\d+_7$/);
	assert.equal((res3.message as { isError: boolean }).isError, true);

	const canceled = entries[5] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((canceled.message as { stopReason: string }).stopReason, "aborted");

	const errMsg = entries[6] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((errMsg.message as { stopReason: string }).stopReason, "error");

	const finalReply = entries[7] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((finalReply.message as { stopReason: string }).stopReason, "stop");

	// Core consumer compatibility checks:
	assert.equal(latestCompletedAssistantText(entries), "Here is the verified summary.");
	assert.ok(overthinkContextPosition(entries));

	const fakeCtx = { sessionManager: createAgySessionManager({ conversationId: "conv-1", cwd: "/tmp", transcriptEntries: entries }) } as unknown as ExtensionCommandContext;
	const showCaptured = captureShowTranscript(fakeCtx, 1);
	assert.ok(showCaptured?.text.includes("Check the two config files"));
	assert.ok(showCaptured?.text.includes("Here is the verified summary."));
	assert.ok(!showCaptured?.text.includes("Half written answer"));
	assert.ok(!showCaptured?.text.includes("Partial streaming output"));
	assert.ok(!showCaptured?.text.includes("contents of a.ts"));
	assert.ok(!showCaptured?.text.includes("System scaffolding"));

	const elevateMessages = captureElevateContext(entries, "messages");
	const elevateFull = captureElevateContext(entries, "full");
	assert.ok(elevateFull.length > elevateMessages.length);
	for (const serialized of [...elevateMessages, ...elevateFull]) {
		assert.equal(serialized.includes("Half written answer"), false, "canceled draft must stay out of elevate context");
	}

	const { messages, sources, sourceIndex } = buildOverthinkReviewContext(
		fakeCtx.sessionManager.buildSessionProjection(),
	);
	assert.equal(sources.length, entries.length - 1);
	const serialized = buildOverthinkSerializedPrompt(messages, `PROMPT\n${sourceIndex}`);
	assert.equal(serialized.includes("Half written answer"), false);
	assert.match(serialized, /\[#1 · user\]/);
	assert.match(serialized, /\[#2 · assistant\]/);
	assert.match(serialized, /\[#3 · toolResult: read_file\]/);
});

test("parseAgyTranscriptText deduplicates repeated step_index tool calls and correlates explicit call IDs out of order", () => {
	const jsonl = [
		JSON.stringify({
			step_index: 1,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			tool_calls: [{ call_id: "call-a", name: "read_file", args: { Path: "a.ts" } }],
		}),
		JSON.stringify({
			step_index: 1,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			tool_calls: [{ call_id: "call-b", name: "read_file", args: { Path: "b.ts" } }],
		}),
		// Out-of-order explicit ID completion: call-b finishes before call-a.
		JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", call_id: "call-b", content: "B-out" }),
		JSON.stringify({ step_index: 3, type: "GENERIC", status: "DONE", call_id: "call-a", content: "A-out" }),
		// Repeated step_index without explicit call IDs must still produce distinct toolCallIds.
		JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run", args: {} }] }),
		JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run", args: {} }] }),
		// GENERIC step with only an unrelated step.id (no call_id/tool_call_id) must still pair FIFO.
		JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", id: "host-generic-step-99", content: "Run 1 out" }),
		JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", id: "host-generic-step-100", content: "Run 2 out" }),
		// Canceled planner tool calls must NOT steal later GENERIC results or leak across turns.
		JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", status: "CANCELED", tool_calls: [{ name: "canceled_tool", args: {} }] }),
		JSON.stringify({ step_index: 7, type: "GENERIC", status: "DONE", id: "step-after-cancel", content: "Orphaned out" }),
		JSON.stringify({ step_index: 8, type: "USER_INPUT", content: "Next turn" }),
		JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "real_tool", args: {} }] }),
		JSON.stringify({ step_index: 10, type: "GENERIC", status: "DONE", id: "step-real-out", content: "Real out" }),
	].join("\n");

	const entries = parseAgyTranscriptText(jsonl);
	const resFirst = entries[2] as Extract<(typeof entries)[number], { type: "message" }>;
	const resSecond = entries[3] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((resFirst.message as { toolCallId: string }).toolCallId, "call-b");
	assert.equal((resSecond.message as { toolCallId: string }).toolCallId, "call-a");

	const tc1 = ((entries[4] as Extract<(typeof entries)[number], { type: "message" }>).message as { content: Array<{ id: string }> }).content[0]!;
	const tc2 = ((entries[5] as Extract<(typeof entries)[number], { type: "message" }>).message as { content: Array<{ id: string }> }).content[0]!;
	assert.notEqual(tc1.id, tc2.id);
	const resFifo = entries[6] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((resFifo.message as { toolCallId: string }).toolCallId, tc1.id);

	const resAfterCancel = entries[9] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((resAfterCancel.message as { toolName: string }).toolName, "tool");
	assert.equal((resAfterCancel.message as { toolCallId: string }).toolCallId, "step-after-cancel");
	const resRealTurn = entries[12] as Extract<(typeof entries)[number], { type: "message" }>;
	assert.equal((resRealTurn.message as { toolName: string }).toolName, "real_tool");
});

test("buildAdvisorSnapshotFromInput strips pending AGY bro_advisor call via isAgyAdvisorToolCall", () => {
	const jsonl = [
		JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Review our race condition" }),
		JSON.stringify({
			step_index: 1,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			content: "Consulting advisor now.",
			tool_calls: [
				{
					name: "call_mcp_tool",
					args: { ServerName: "pi-bro", ToolName: "bro_advisor", Arguments: { question: "Is this atomic?" } },
				},
			],
		}),
	].join("\n");

	const entries = parseAgyTranscriptText(jsonl);
	const snapshot = buildAdvisorSnapshotFromInput({
		entries: entries as unknown as Record<string, unknown>[],
		isSelfToolCall: isAgyAdvisorToolCall,
		systemPromptUnavailableLabel: "(none in MCP)",
		toolsUnavailableLabel: "(none in MCP)",
	});

	assert.doesNotMatch(snapshot.text, /call_mcp_tool/);
	assert.match(snapshot.text, /Consulting advisor now\./);
	assert.match(snapshot.text, /Review our race condition/);

	// Oversized raw toolCall arguments must still honor the strict 120,000-character outbound snapshot limit.
	const hugeJsonl = [
		JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "EARLY_USER_PROMPT" }),
		JSON.stringify({
			step_index: 1,
			type: "PLANNER_RESPONSE",
			status: "DONE",
			content: "Writing large payload.",
			tool_calls: [{ id: "tc-huge", name: "write_file", args: { content: "X".repeat(150_000) } }],
		}),
	].join("\n");
	const hugeEntries = parseAgyTranscriptText(hugeJsonl);
	const capped = buildAdvisorSnapshotFromInput({
		entries: hugeEntries as unknown as Record<string, unknown>[],
		isSelfToolCall: isAgyAdvisorToolCall,
		systemPromptUnavailableLabel: "(none in MCP)",
		toolsUnavailableLabel: "(none in MCP)",
	});
	assert.equal(capped.broTruncated, true);
	assert.ok(capped.text.length <= 120_000, `expected <= 120000 chars, got ${capped.text.length}`);
	assert.ok(capped.compactedEntries >= 1);
	assert.match(capped.text, /\[omitted \d+ chars/);
	assert.match(capped.text, /EARLY_USER_PROMPT/);

	const tightCapped = buildAdvisorSnapshotFromInput({
		entries: hugeEntries as unknown as Record<string, unknown>[],
		isSelfToolCall: isAgyAdvisorToolCall,
		maxChars: 1_000,
		systemPromptUnavailableLabel: "(none in MCP)",
		toolsUnavailableLabel: "(none in MCP)",
	});
	assert.ok(tightCapped.text.length <= 1_000, `expected <= 1000 chars, got ${tightCapped.text.length}`);
});

test("session-store validates IDs, writes live/private files atomically, prunes dead/expired live sessions, and rejects symlinks", async () => {
	await withTempAgyEnv(async ({ root, state }) => {
		assert.equal(isValidConversationId("conv_123-abc.4"), true);
		assert.equal(isValidConversationId("."), false);
		assert.equal(isValidConversationId(".."), false);
		assert.equal(isValidConversationId("../escape"), false);
		assert.equal(isValidConversationId("a/b"), false);
		assert.equal(isValidConversationId(""), false);

		await assert.rejects(() =>
			upsertLiveSession({
				conversationId: "../bad",
				transcriptPath: "/tmp/t.jsonl",
				cwd: root,
				lastEvent: "SessionStart",
				status: "active",
			}),
		);

		const created = await upsertLiveSession({
			conversationId: "conv-live-a",
			transcriptPath: join(root, "a.jsonl"),
			cwd: join(root, "proj-a"),
			pid: process.pid,
			startedAt: "2026-12-10T01:00:00.000Z",
			updatedAt: "2026-12-10T01:00:00.000Z",
			lastEvent: "SessionStart",
			status: "active",
		});
		assert.equal(created.startedAt, "2026-12-10T01:00:00.000Z");

		const updated = await upsertLiveSession({
			conversationId: "conv-live-a",
			transcriptPath: "",
			cwd: "",
			pid: process.pid,
			updatedAt: "2026-12-10T02:00:00.000Z",
			lastEvent: "Stop",
			status: "idle",
		});
		assert.equal(updated.startedAt, "2026-12-10T01:00:00.000Z");
		assert.equal(updated.transcriptPath, join(root, "a.jsonl"));
		assert.equal(updated.status, "idle");

		await upsertLiveSession({
			conversationId: "conv-live-b",
			transcriptPath: join(root, "b.jsonl"),
			cwd: join(root, "proj-b"),
			pid: process.pid,
			updatedAt: "2026-12-10T02:05:00.000Z",
			lastEvent: "PreInvocation",
			status: "active",
		});
		await upsertLiveSession({
			conversationId: "conv-dead-pid",
			transcriptPath: join(root, "dead.jsonl"),
			cwd: join(root, "proj-a"),
			pid: 999999,
			updatedAt: "2026-12-10T02:05:00.000Z",
			lastEvent: "PreInvocation",
			status: "active",
		});
		await upsertLiveSession({
			conversationId: "conv-expired",
			transcriptPath: join(root, "old.jsonl"),
			cwd: join(root, "proj-a"),
			pid: process.pid,
			updatedAt: "2026-12-01T00:00:00.000Z",
			lastEvent: "Stop",
			status: "idle",
		});

		const sessions = await listLiveSessions({
			cwd: join(root, "proj-a"),
			nowMs: Date.parse("2026-12-10T02:10:00.000Z"),
			isPidAlive: (pid) => pid !== 999999,
		});
		assert.deepEqual(
			sessions.map((s) => s.conversationId),
			["conv-live-a", "conv-live-b"],
		);
		assert.equal(await readLiveSession("conv-dead-pid"), undefined);
		assert.equal(await readLiveSession("conv-expired"), undefined);

		const entry = await appendPrivateEntry("conv-live-a", "bro-simplify-state", { state: { draft: "hello" } });
		assert.equal(entry.type, "custom");
		const priv = await readPrivateEntries("conv-live-a");
		assert.equal(priv.length, 1);

		// Size bound applies to existing.size + new line bytes before appending, serialized across concurrent writers.
		const capFile = join(state, "sessions", "conv-cap.jsonl");
		mkdirSync(join(state, "sessions"), { recursive: true });
		writeFileSync(capFile, "");
		truncateSync(capFile, 20 * 1024 * 1024);
		await assert.rejects(
			() => appendPrivateEntry("conv-cap", "bro-simplify-state", { state: { draft: "overflow" } }),
			/would exceed 20971520 bytes/,
		);
		assert.equal(statSync(capFile).size, 20 * 1024 * 1024);

		// Concurrent appends near the 20 MiB boundary must serialize cleanly without making the file unreadable.
		const raceFile = join(state, "sessions", "conv-race.jsonl");
		writeFileSync(raceFile, Buffer.alloc(20 * 1024 * 1024 - 220, 0x0a));
		const raceResults = await Promise.allSettled([
			appendPrivateEntry("conv-race", "bro-simplify-state", { state: { seq: 1 } }),
			appendPrivateEntry("conv-race", "bro-simplify-state", { state: { seq: 2 } }),
		]);
		assert.equal(raceResults.filter((r) => r.status === "fulfilled").length, 1);
		assert.equal(raceResults.filter((r) => r.status === "rejected").length, 1);
		assert.ok(statSync(raceFile).size <= 20 * 1024 * 1024);
		assert.equal((await readPrivateEntries("conv-race")).length, 1);

		// Partial unterminated line at EOF must not swallow the next appended record.
		const partialFile = join(state, "sessions", "conv-partial.jsonl");
		writeFileSync(partialFile, '{"type":"custom","partial":true');
		await appendPrivateEntry("conv-partial", "bro-simplify-state", { state: { recovered: true } });
		const recoveredEntries = await readPrivateEntries("conv-partial");
		assert.equal(recoveredEntries.length, 1);
		assert.deepEqual((recoveredEntries[0] as { data: unknown }).data, { state: { recovered: true } });

		// Existing lock file (>60s old) fails closed without unlinking or breaking mutual exclusion.
		const busyLockFile = join(state, "sessions", "conv-busy-lock.jsonl");
		const busyLockPath = `${busyLockFile}.lock`;
		writeFileSync(busyLockPath, "999999\n");
		const past = new Date(Date.now() - 60_000);
		utimesSync(busyLockPath, past, past);
		let ranLockedWork = false;
		await assert.rejects(
			() =>
				withFileLock(
					busyLockPath,
					async () => {
						ranLockedWork = true;
					},
					{ maxAttempts: 3, retryDelayMs: 5 },
				),
			/Session file is busy \(lock exists \(pid 999999\)\)/,
		);
		assert.equal(ranLockedWork, false);
		assert.equal(existsSync(busyLockPath), true);
		assert.equal(readFileSync(busyLockPath, "utf8"), "999999\n");

		// Invalid maxAttempts and retryDelayMs values must fail before entering lock cleanup so they never unlink an active lock.
		for (const badOptions of [
			{ maxAttempts: 0 },
			{ maxAttempts: -1 },
			{ retryDelayMs: -1 },
			{ retryDelayMs: Number.NaN },
			{ retryDelayMs: Number.POSITIVE_INFINITY },
		]) {
			await assert.rejects(
				() =>
					withFileLock(
						busyLockPath,
						async () => {
							ranLockedWork = true;
						},
						badOptions,
					),
				RangeError,
			);
			assert.equal(existsSync(busyLockPath), true);
			assert.equal(readFileSync(busyLockPath, "utf8"), "999999\n");
		}

		// readRegularFileNoFollow enforces exact byte limits.
		const exactFile = join(root, "exact-bytes.txt");
		writeFileSync(exactFile, "abcde");
		assert.equal(
			await readRegularFileNoFollow(exactFile, 5, { nonRegularMessage: "nonreg", tooLargeMessage: "toobig" }),
			"abcde",
		);
		await assert.rejects(
			() => readRegularFileNoFollow(exactFile, 4, { nonRegularMessage: "nonreg", tooLargeMessage: "toobig" }),
			/toobig/,
		);

		// Symmetrical symlink rejection on appendPrivateEntry.
		const secretTarget = join(root, "secret-target.jsonl");
		writeFileSync(secretTarget, "do-not-touch\n");
		const symSidecar = join(state, "sessions", "conv-sym.jsonl");
		symlinkSync(secretTarget, symSidecar);
		await assert.rejects(
			() => appendPrivateEntry("conv-sym", "bro-simplify-state", { secret: true }),
			/non-regular private session file/,
		);
		assert.equal(readFileSync(secretTarget, "utf8"), "do-not-touch\n");

		const missingOptional = await readAgyTranscript(join(root, "does-not-exist.jsonl"), { optional: true });
		assert.deepEqual(missingOptional, []);

		const realTarget = join(root, "real.jsonl");
		const symlinkTarget = join(root, "sym.jsonl");
		writeFileSync(realTarget, `${JSON.stringify({ type: "USER_INPUT", content: "hi" })}\n`);
		symlinkSync(realTarget, symlinkTarget);
		await assert.rejects(() => readAgyTranscript(symlinkTarget), /non-regular transcript path/);
	});
});

test("cleanChildEnv preserves user CLI/auth overrides while stripping session/IPC vars and setting BRO_INTERNAL_CHILD", () => {
	const cleaned = cleanChildEnv({
		PATH: "/usr/bin",
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		ANTIGRAVITY_APP_DATA_DIR: "/custom/agy-data",
		ANTIGRAVITY_CONFIG_REL_DIR: ".custom-gemini",
		ANTIGRAVITY_CONVERSATION_ID: "conv-host",
		ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:1234",
		ORCA_AGENT_SESSION_ID: "orca-sess",
	});
	assert.equal(cleaned.BRO_INTERNAL_CHILD, "1");
	assert.equal(cleaned.AGY_CLI_DISABLE_AUTO_UPDATE, "1");
	assert.equal(cleaned.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
	assert.equal(cleaned.ANTIGRAVITY_APP_DATA_DIR, "/custom/agy-data");
	assert.equal(cleaned.ANTIGRAVITY_CONFIG_REL_DIR, ".custom-gemini");
	assert.equal(cleaned.ANTIGRAVITY_CONVERSATION_ID, undefined);
	assert.equal(cleaned.ANTIGRAVITY_LS_ADDRESS, undefined);
	assert.equal(cleaned.ORCA_AGENT_SESSION_ID, undefined);
});

test("convertToLlm preserves [Output truncated] fallback and copyBroText awaits native clipboard rejection", async () => {
	const converted = convertToLlm([
		{
			role: "bashExecution",
			command: "echo hi",
			output: "hi",
			truncated: true,
			timestamp: 1,
		},
	]);
	assert.equal(converted.length, 1);
	assert.match(((converted[0] as unknown) as { content: Array<{ text: string }> }).content[0]!.text, /\[Output truncated\]/);

	const fallbackCalls: Array<{ cmd: string; value: string }> = [];
	await copyBroText("copied payload", {
		nativeClipboard: {
			setText: async () => {
				throw new Error("clipboard unavailable");
			},
		},
		runCommand: async (cmd, _args, value) => {
			fallbackCalls.push({ cmd, value });
			return true;
		},
	});
	assert.equal(fallbackCalls.length, 1);
	assert.equal(fallbackCalls[0]!.value, "copied payload");
});
