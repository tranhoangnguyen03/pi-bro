import "./env-agy.ts";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { isValidConversationId, upsertLiveSession } from "./session-store.ts";
import { isRecord } from "../util.ts";

function stringOrEmpty(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export async function processHookInput(
	rawStdin: string,
	env: NodeJS.ProcessEnv = process.env,
	hostPid: number = process.ppid,
): Promise<Record<string, unknown>> {
	if (env.BRO_INTERNAL_CHILD === "1") {
		return {};
	}

	let parsed: unknown = {};
	const trimmed = rawStdin.trim();
	if (trimmed) {
		try {
			parsed = JSON.parse(trimmed) as unknown;
		} catch {
			return {};
		}
	}
	if (!isRecord(parsed)) return {};

	const event = stringOrEmpty(parsed.hookEventName ?? parsed.hook_event_name);
	const conversationId = stringOrEmpty(
		parsed.conversationId ?? parsed.conversation_id ?? env.ANTIGRAVITY_CONVERSATION_ID,
	);
	const transcriptPath = stringOrEmpty(parsed.transcriptPath ?? parsed.transcript_path);
	const cwd = stringOrEmpty(parsed.cwd);
	const pid = process.platform !== "win32" && hostPid > 0 ? hostPid : undefined;

	if (event === "SessionStart" || event === "PreInvocation" || event === "Stop") {
		if (isValidConversationId(conversationId)) {
			await upsertLiveSession({
				conversationId,
				transcriptPath,
				cwd,
				pid,
				lastEvent: event,
				status: event === "Stop" ? "idle" : "active",
				lockOptions: { maxAttempts: 40, retryDelayMs: 25 },
			}).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				process.stderr.write(`[pi-bro hook] Failed to record live session ${conversationId}: ${message}\n`);
			});
		}
		return {};
	}

	return {};
}

async function readStdinUtf8(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	}
	return Buffer.concat(chunks).toString("utf8");
}

function isMainEntrypoint(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return pathToFileURL(realpathSync(entry)).href === import.meta.url;
	} catch {
		return false;
	}
}

if (isMainEntrypoint()) {
	try {
		if (process.env.BRO_INTERNAL_CHILD === "1") {
			process.stdout.write("{}\n");
			process.exit(0);
		}
		const raw = await readStdinUtf8();
		const output = await processHookInput(raw);
		process.stdout.write(`${JSON.stringify(output)}\n`);
	} catch {
		process.stdout.write("{}\n");
	}
}
