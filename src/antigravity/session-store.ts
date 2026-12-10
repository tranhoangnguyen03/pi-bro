import "./env-agy.ts";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { getAgyLiveDir, getAgySessionsDir } from "./env-agy.ts";
import { isRecord } from "../util.ts";

export type LiveSessionStatus = "active" | "idle";

export type LiveSessionRecord = {
	conversationId: string;
	transcriptPath: string;
	cwd: string;
	pid?: number;
	startedAt: string;
	updatedAt: string;
	lastEvent: string;
	status: LiveSessionStatus;
};

export type UpsertLiveSessionInput = {
	conversationId: string;
	transcriptPath: string;
	cwd: string;
	pid?: number;
	startedAt?: string;
	updatedAt?: string;
	lastEvent: string;
	status: LiveSessionStatus;
	lockOptions?: Pick<FileLockOptions, "maxAttempts" | "retryDelayMs">;
};

export type ListLiveSessionsOptions = {
	cwd?: string;
	pruneStale?: boolean;
	maxAgeMs?: number;
	nowMs?: number;
	isPidAlive?: (pid: number) => boolean;
};

const DEFAULT_MAX_LIVE_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_LIVE_FILE_BYTES = 1_000_000;
const MAX_PRIVATE_SIDECAR_BYTES = 20 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const NOFOLLOW_RDONLY = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const NOFOLLOW_APPEND = constants.O_CREAT | constants.O_APPEND | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function isNonRegularOpenError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	return code === "ELOOP" || code === "ENXIO" || code === "EISDIR";
}

export async function readRegularFileNoFollow(
	filePath: string,
	maxBytes: number,
	options: {
		allowMissing?: boolean;
		nonRegularMessage: string;
		tooLargeMessage: string;
	},
): Promise<string | undefined> {
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(filePath, NOFOLLOW_RDONLY);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (options.allowMissing && code === "ENOENT") return undefined;
		if (isNonRegularOpenError(error)) throw new Error(options.nonRegularMessage);
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) {
			throw new Error(options.nonRegularMessage);
		}
		if (info.size > maxBytes) {
			throw new Error(options.tooLargeMessage);
		}
		const chunks: Buffer[] = [];
		let totalBytes = 0;
		const limit = maxBytes + 1;
		while (totalBytes < limit) {
			const toRead = Math.min(READ_CHUNK_BYTES, limit - totalBytes);
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await handle.read(buf, 0, toRead, null);
			if (bytesRead === 0) break;
			totalBytes += bytesRead;
			if (totalBytes > maxBytes) {
				throw new Error(options.tooLargeMessage);
			}
			chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead));
		}
		return Buffer.concat(chunks, totalBytes).toString("utf8");
	} finally {
		await handle.close();
	}
}

export type FileLockOptions = {
	skipIfBusy?: boolean;
	maxAttempts?: number;
	retryDelayMs?: number;
};

export async function withFileLock<T>(
	lockPath: string,
	work: () => Promise<T>,
	options: FileLockOptions = {},
): Promise<T | undefined> {
	if (options.maxAttempts !== undefined && (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1)) {
		throw new RangeError(`maxAttempts must be a positive integer (got ${options.maxAttempts})`);
	}
	if (options.retryDelayMs !== undefined && (!Number.isFinite(options.retryDelayMs) || options.retryDelayMs < 0)) {
		throw new RangeError(`retryDelayMs must be a non-negative finite number (got ${options.retryDelayMs})`);
	}
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	const maxAttempts = options.skipIfBusy ? 1 : (options.maxAttempts ?? 200);
	const retryDelayMs = options.retryDelayMs ?? 25;
	for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
		try {
			handle = await open(lockPath, "wx", 0o600);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "EEXIST") throw error;
			if (options.skipIfBusy) return undefined;
			if (attempt === maxAttempts - 1) {
				const rawOwner = await readRegularFileNoFollow(lockPath, 64, {
					allowMissing: true,
					nonRegularMessage: "non-regular lock",
					tooLargeMessage: "oversized lock",
				}).catch(() => undefined);
				const ownerPid = Number(rawOwner?.trim());
				const ownerHint = Number.isInteger(ownerPid) && ownerPid > 0 ? ` (pid ${ownerPid})` : "";
				throw new Error(
					`Session file is busy (lock exists${ownerHint}). Close other writers or remove stale lock: ${lockPath}`,
				);
			}
			await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, retryDelayMs));
		}
	}
	if (!handle) {
		throw new Error(`Failed to acquire lock: ${lockPath}`);
	}
	const acquired = handle;
	try {
		await acquired.writeFile(`${process.pid}\n`, "utf8").catch(() => undefined);
		return await work();
	} finally {
		await acquired.close().catch(() => undefined);
		await rm(lockPath, { force: true }).catch(() => undefined);
	}
}

export function isValidConversationId(id: unknown): id is string {
	return typeof id === "string" && id !== "." && id !== ".." && /^[A-Za-z0-9._-]{1,128}$/.test(id);
}

function assertConversationId(id: unknown): string {
	if (!isValidConversationId(id)) {
		throw new Error(`Invalid Antigravity conversation id: ${JSON.stringify(id)}`);
	}
	return id;
}

export function liveSessionFile(conversationId: string): string {
	return join(getAgyLiveDir(), `${assertConversationId(conversationId)}.json`);
}

export function privateSessionFile(conversationId: string): string {
	return join(getAgySessionsDir(), `${assertConversationId(conversationId)}.jsonl`);
}

function defaultIsPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

function parseLiveRecord(raw: unknown, expectedId?: string): LiveSessionRecord | undefined {
	if (!isRecord(raw)) return undefined;
	if (!isValidConversationId(raw.conversationId)) return undefined;
	if (expectedId !== undefined && raw.conversationId !== expectedId) return undefined;
	if (typeof raw.transcriptPath !== "string" || typeof raw.cwd !== "string") return undefined;
	if (typeof raw.startedAt !== "string" || typeof raw.updatedAt !== "string" || typeof raw.lastEvent !== "string") {
		return undefined;
	}
	if (raw.status !== "active" && raw.status !== "idle") return undefined;
	if (raw.pid !== undefined && (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0)) {
		return undefined;
	}
	return {
		conversationId: raw.conversationId,
		transcriptPath: raw.transcriptPath,
		cwd: raw.cwd,
		...(raw.pid !== undefined ? { pid: raw.pid } : {}),
		startedAt: raw.startedAt,
		updatedAt: raw.updatedAt,
		lastEvent: raw.lastEvent,
		status: raw.status,
	};
}

export async function readLiveSession(conversationId: string): Promise<LiveSessionRecord | undefined> {
	if (!isValidConversationId(conversationId)) return undefined;
	const file = liveSessionFile(conversationId);
	try {
		const raw = await readRegularFileNoFollow(file, MAX_LIVE_FILE_BYTES, {
			allowMissing: true,
			nonRegularMessage: `Refusing non-regular live session file: ${file}`,
			tooLargeMessage: `Live session file exceeds ${MAX_LIVE_FILE_BYTES} bytes: ${file}`,
		});
		if (raw === undefined) return undefined;
		const parsed = JSON.parse(raw) as unknown;
		return parseLiveRecord(parsed, conversationId);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || error instanceof SyntaxError) return undefined;
		if (error instanceof Error && (error.message.startsWith("Refusing non-regular") || error.message.startsWith("Live session file exceeds"))) {
			return undefined;
		}
		throw error;
	}
}

export async function upsertLiveSession(input: UpsertLiveSessionInput): Promise<LiveSessionRecord> {
	const conversationId = assertConversationId(input.conversationId);
	const dir = getAgyLiveDir();
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const file = liveSessionFile(conversationId);

	const result = await withFileLock(`${file}.lock`, async () => {
		const existing = await readLiveSession(conversationId).catch(() => undefined);
		const nowIso = input.updatedAt ?? new Date().toISOString();
		const record: LiveSessionRecord = {
			conversationId,
			transcriptPath: input.transcriptPath || existing?.transcriptPath || "",
			cwd: input.cwd || existing?.cwd || "",
			...(typeof input.pid === "number" && Number.isInteger(input.pid) && input.pid > 0
				? { pid: input.pid }
				: existing?.pid !== undefined
					? { pid: existing.pid }
					: {}),
			startedAt: input.startedAt ?? existing?.startedAt ?? nowIso,
			updatedAt: nowIso,
			lastEvent: input.lastEvent,
			status: input.status,
		};

		const temp = `${file}.${randomUUID()}.tmp`;
		try {
			await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, {
				encoding: "utf8",
				mode: 0o600,
				flag: "wx",
				flush: true,
			});
			await rename(temp, file);
		} finally {
			await rm(temp, { force: true }).catch(() => undefined);
		}
		return record;
	}, input.lockOptions);
	if (!result) {
		throw new Error(`Failed to acquire live session lock: ${file}.lock`);
	}
	return result;
}

export async function listLiveSessions(options: ListLiveSessionsOptions = {}): Promise<LiveSessionRecord[]> {
	const dir = getAgyLiveDir();
	let names: string[];
	try {
		names = await readdir(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}

	const pruneStale = options.pruneStale ?? true;
	const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_LIVE_AGE_MS;
	const nowMs = options.nowMs ?? Date.now();
	const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
	const activeRecords: LiveSessionRecord[] = [];

	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const id = name.slice(0, -".json".length);
		if (!isValidConversationId(id)) continue;
		const file = liveSessionFile(id);
		const record = await readLiveSession(id);
		if (!record) continue;

		const updatedMs = Date.parse(record.updatedAt);
		const expired = !Number.isFinite(updatedMs) || nowMs - updatedMs > maxAgeMs;
		const deadPid = record.pid !== undefined && !isPidAlive(record.pid);
		if (expired || deadPid) {
			if (pruneStale) {
				await withFileLock(
					`${file}.lock`,
					async () => {
						const latest = await readLiveSession(id).catch(() => undefined);
						if (!latest) return;
						const latestMs = Date.parse(latest.updatedAt);
						const stillExpired = !Number.isFinite(latestMs) || nowMs - latestMs > maxAgeMs;
						const stillDead = latest.pid !== undefined && !isPidAlive(latest.pid);
						if (stillExpired || stillDead) {
							await rm(file, { force: true }).catch(() => undefined);
						}
					},
					{ skipIfBusy: true },
				);
			}
			continue;
		}
		activeRecords.push(record);
	}

	const targetCwd = options.cwd ? resolve(options.cwd) : undefined;
	activeRecords.sort((a, b) => {
		if (targetCwd) {
			const aMatch = a.cwd ? resolve(a.cwd) === targetCwd : false;
			const bMatch = b.cwd ? resolve(b.cwd) === targetCwd : false;
			if (aMatch !== bMatch) return aMatch ? -1 : 1;
		}
		return b.updatedAt.localeCompare(a.updatedAt);
	});
	return activeRecords;
}

export async function readPrivateEntries(conversationId: string): Promise<SessionEntry[]> {
	if (!isValidConversationId(conversationId)) return [];
	const file = privateSessionFile(conversationId);
	const raw = await readRegularFileNoFollow(file, MAX_PRIVATE_SIDECAR_BYTES, {
		allowMissing: true,
		nonRegularMessage: `Refusing non-regular private session file: ${file}`,
		tooLargeMessage: `Private session file exceeds ${MAX_PRIVATE_SIDECAR_BYTES} bytes: ${file}`,
	});
	if (raw === undefined) return [];
	const entries: SessionEntry[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as unknown;
			if (isRecord(parsed) && parsed.type === "custom" && typeof parsed.customType === "string") {
				entries.push(parsed as unknown as SessionEntry);
			}
		} catch {
			// Skip incomplete/corrupt trailing line cleanly.
		}
	}
	return entries;
}

export async function appendPrivateEntry(
	conversationId: string,
	customType: string,
	data: unknown,
): Promise<SessionEntry> {
	const id = assertConversationId(conversationId);
	const dir = getAgySessionsDir();
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const entry = {
		type: "custom" as const,
		id: randomUUID(),
		parentId: null,
		timestamp: new Date().toISOString(),
		customType,
		data,
	} as unknown as SessionEntry;
	const file = privateSessionFile(id);
	const line = `${JSON.stringify(entry)}\n`;

	await withFileLock(`${file}.lock`, async () => {
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await open(file, NOFOLLOW_APPEND, 0o600);
		} catch (error) {
			if (isNonRegularOpenError(error)) {
				throw new Error(`Refusing non-regular private session file: ${file}`);
			}
			throw error;
		}
		try {
			const info = await handle.stat();
			if (!info.isFile()) {
				throw new Error(`Refusing non-regular private session file: ${file}`);
			}
			let payload = line;
			if (info.size > 0) {
				const tail = Buffer.alloc(1);
				const { bytesRead } = await handle.read(tail, 0, 1, info.size - 1);
				if (bytesRead === 1 && tail[0] !== 0x0a) {
					payload = `\n${line}`;
				}
			}
			const payloadBytes = Buffer.byteLength(payload, "utf8");
			if (info.size + payloadBytes > MAX_PRIVATE_SIDECAR_BYTES) {
				throw new Error(`Private session file would exceed ${MAX_PRIVATE_SIDECAR_BYTES} bytes: ${file}`);
			}
			const buf = Buffer.from(payload, "utf8");
			let written = 0;
			while (written < buf.length) {
				const { bytesWritten } = await handle.write(buf, written, buf.length - written);
				if (bytesWritten <= 0) throw new Error(`Short write appending to ${file}`);
				written += bytesWritten;
			}
			await handle.sync();
		} finally {
			await handle.close();
		}
	});
	return entry;
}
