#!/usr/bin/env node
import "./env-agy.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, lstatSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { cp, link, lstat, mkdir, open, readdir, readFile, readlink, rename, rm, rmdir, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { ADVISOR_TOOL_NAME, advisorSteeringFile } from "../advisor-core.ts";
import { stopActiveBackendExecutions } from "../backend.ts";
import { doctorReport, showBroConfigModal, type DoctorReportOptions } from "../doctor.ts";
import { openElevateModal } from "../elevate.ts";
import { showAdvisorSteerModal, showBroModal, showPreferencesModal } from "../explain-modal.ts";
import { expandHomeDir } from "../paths.ts";
import { BRO_MODES, parseBroMode } from "../prompt.ts";
import { readMemoryStore } from "../remember-store.ts";
import { openRememberModal } from "../remember.ts";
import {
	restorePrivateBroState,
	SHOW_SESSION_ENTRY,
	SIMPLIFY_SESSION_ENTRY,
} from "../session-state.ts";
import { readSettings, writeSettings } from "../settings.ts";
import { openShowModal } from "../show-ui.ts";
import { parseShowArguments, resolveShowThread } from "../show.ts";
import { parseSimplifyRequest } from "../simplify-engine.ts";
import { openSimplifyWorkflow } from "../simplify-ui.ts";
import { errorMessage, isRecord } from "../util.ts";
import { getAgySharedDir, getAgyStateDir } from "./env-agy.ts";
import { openAgyOverthinkModal } from "./overthink.ts";
import {
	appendPrivateEntry,
	isValidConversationId,
	listLiveSessions,
	readLiveSession,
	readPrivateEntries,
	withFileLock,
	type LiveSessionRecord,
} from "./session-store.ts";
import { createAgySessionManager, readAgyTranscript, type AgySessionManager } from "./transcript.ts";
import { createAgyExtensionApi, createAgyTheme, runWithAgyTui } from "./tui-host.ts";

export type ParsedCliArgs = {
	command: string;
	positionals: string[];
	sessionId?: string;
	transcriptPath?: string;
	copy: boolean;
	linkBin: boolean;
	force: boolean;
	plain: boolean;
	help: boolean;
	version: boolean;
};

const FREE_TEXT_COMMANDS = new Set(["simplify", "show", "elevate", "remember-me"]);

function packageRoot(): string {
	return resolve(dirname(fileURLToPath(import.meta.url)), "../..");
}

function readPackageVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8")) as { version?: string };
		return pkg.version ?? "0.0.0-dev";
	} catch {
		return "0.0.0-dev";
	}
}

function agyConfigDir(): string {
	const envDir = process.env.AGY_CONFIG_DIR?.trim();
	return envDir ? expandHomeDir(envDir) : join(homedir(), ".gemini", "config");
}

function agyBinDir(): string {
	const envDir = process.env.AGY_BIN_DIR?.trim();
	return envDir ? expandHomeDir(envDir) : join(homedir(), ".local", "bin");
}

function pluginSourceDir(): string {
	return join(packageRoot(), "plugins", "antigravity");
}

function pluginInstallTarget(): string {
	return join(agyConfigDir(), "plugins", "pi-bro");
}

function cliEntryTarget(): string {
	return join(packageRoot(), "dist", "antigravity", "cli.js");
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	const positionals: string[] = [];
	let command: string | undefined;
	let consumingFreeText = false;
	let sessionId: string | undefined;
	let transcriptPath: string | undefined;
	let copy = false;
	let linkBin = false;
	let force = false;
	let plain = false;
	let help = false;
	let version = false;

	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg === "--session" || arg.startsWith("--session=")) {
			const val = arg === "--session" ? argv[++i] : arg.slice("--session=".length);
			if (!val || val.startsWith("-")) throw new Error("--session requires a conversation ID.");
			sessionId = val;
			continue;
		}
		if (arg === "--transcript" || arg.startsWith("--transcript=")) {
			const val = arg === "--transcript" ? argv[++i] : arg.slice("--transcript=".length);
			if (!val || val.startsWith("-")) throw new Error("--transcript requires a file path.");
			transcriptPath = expandHomeDir(val);
			continue;
		}
		if (consumingFreeText) {
			positionals.push(arg);
			continue;
		}
		if (arg === "-h" || arg === "--help") {
			help = true;
		} else if (arg === "-v" || arg === "--version") {
			version = true;
		} else if (arg === "--copy") {
			copy = true;
		} else if (arg === "--link-bin") {
			linkBin = true;
		} else if (arg === "--force") {
			force = true;
		} else if (arg === "--plain") {
			plain = true;
		} else if (arg.startsWith("-")) {
			throw new Error(`Unknown flag: ${arg}. Run \`agy-bro --help\`.`);
		} else if (!command) {
			command = arg.toLowerCase();
		} else {
			positionals.push(arg);
			if (FREE_TEXT_COMMANDS.has(command)) {
				consumingFreeText = true;
			}
		}
	}

	const resolvedCommand = help ? "help" : (command ?? "simplify");
	const rest = help ? [] : positionals;
	return {
		command: resolvedCommand,
		positionals: rest,
		sessionId,
		transcriptPath,
		copy,
		linkBin,
		force,
		plain,
		help,
		version,
	};
}

function printHelp(): void {
	process.stdout.write(
		[
			`agy-bro ${readPackageVersion()} — Private sidekick for Antigravity`,
			"",
			"Usage:",
			"  agy-bro [flags] [command] [args...]",
			"",
			"Commands:",
			"  simplify [latest|text ...|file ...|url ...]   Explain the latest reply or source (default command)",
			"  show [n-turns] [query]                        Interactive browser visual explainer",
			"  elevate [request]                             Upgrade a prompt before sending it",
			"  remember-me [thought]                         Curate private personal memories (`about_user`)",
			"  overthink                                     Manual second-look review over current session",
			"  config                                        Configure shared defaults and feature overrides",
			"  doctor [--plain]                              Check plugin install, storage, and backends",
			"  preferences                                   Edit shared response preferences",
			"  advisor-steer                                 Edit per-session advisor steering",
			"  mode [brief|balanced|faithful]                View or change Simplify mode",
			"  sessions                                      List active Antigravity sessions recorded by hooks",
			"  install [--copy] [--link-bin] [--force]       Install Antigravity plugin into ~/.gemini/config/plugins/pi-bro",
			"  uninstall [--link-bin] [--force]              Remove the installed Antigravity plugin",
			"  help | --help | --version                     Show this help or print version",
			"",
			"Global flags:",
			"  --session <id>       Attach to a specific Antigravity conversation ID",
			"  --transcript <path>  Read an explicit transcript_full.jsonl file (read-only without --session)",
			"",
		].join("\n"),
	);
}

function assertInteractiveTty(command: string): void {
	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		throw new Error(`\`agy-bro ${command}\` requires an interactive terminal (TTY).`);
	}
}

function canonicalTargetPath(targetPath: string): string {
	const full = resolve(targetPath);
	const parentDir = dirname(full);
	if (parentDir === full) return full;
	let cursor = parentDir;
	const suffix: string[] = [basename(full)];
	while (true) {
		try {
			const real = realpathSync(cursor);
			return join(real, ...suffix.reverse());
		} catch {
			const next = dirname(cursor);
			if (next === cursor) return full;
			suffix.push(basename(cursor));
			cursor = next;
		}
	}
}

export async function installLockPaths(target: string, binLink?: string): Promise<string[]> {
	const lockDir = join(homedir(), ".pi", ".bro-install-locks");
	await mkdir(lockDir, { recursive: true, mode: 0o700 });
	const paths = [target, ...(binLink ? [binLink] : [])].map((item) => {
		const digest = createHash("sha256").update(canonicalTargetPath(item)).digest("hex").slice(0, 16);
		return join(lockDir, `.install-${digest}.lock`);
	});
	return [...new Set(paths)].sort();
}

async function withInstallLocks<T>(lockPaths: readonly string[], work: () => Promise<T>): Promise<T> {
	const ordered = [...new Set(lockPaths)].sort();
	const runAt = async (index: number): Promise<T> => {
		if (index >= ordered.length) return work();
		let value!: T;
		await withFileLock(ordered[index]!, async () => {
			value = await runAt(index + 1);
		});
		return value;
	};
	return runAt(0);
}

async function runInstall(args: ParsedCliArgs): Promise<void> {
	const src = pluginSourceDir();
	const target = pluginInstallTarget();
	const hookPath = join(src, "dist", "hook.js");
	const mcpPath = join(src, "dist", "mcp.js");
	if (!existsSync(join(src, "plugin.json")) || !existsSync(hookPath) || !existsSync(mcpPath)) {
		throw new Error(`Antigravity plugin bundles not found under ${src}. Run \`npm run build:agy\` or reinstall pi-bro.`);
	}

	const cliTarget = cliEntryTarget();
	if (args.linkBin && !existsSync(cliTarget)) {
		throw new Error(`Built CLI entrypoint not found at ${cliTarget}. Run \`npm run build:agy\` or reinstall pi-bro.`);
	}

	const linkedBinPath = args.linkBin ? join(agyBinDir(), "agy-bro") : undefined;
	const lockPaths = await installLockPaths(target, linkedBinPath);

	await withInstallLocks(lockPaths, async () => {
		await mkdir(dirname(target), { recursive: true });
		if (linkedBinPath) {
			await mkdir(dirname(linkedBinPath), { recursive: true });
		}
		let existingStat;
		try {
			existingStat = await lstat(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (existingStat && !args.force) {
			throw new Error(`Plugin already exists at ${target}. Pass --force to replace it.`);
		}

		let existingBinStat;
		if (linkedBinPath) {
			try {
				existingBinStat = await lstat(linkedBinPath);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			if (existingBinStat?.isDirectory()) {
				throw new Error(`${linkedBinPath} is a directory; refusing to replace it.`);
			}
			if (existingBinStat && !args.force) {
				throw new Error(`Binary link already exists at ${linkedBinPath}. Pass --force to replace it.`);
			}
		}

		const pluginStaging = args.copy
			? join(dirname(target), `.pi-bro-${randomUUID()}.staging`)
			: undefined;

		try {
			if (pluginStaging) {
				await cp(src, pluginStaging, { recursive: true });
			}
		} catch (error) {
			if (pluginStaging) await rm(pluginStaging, { recursive: true, force: true }).catch(() => undefined);
			throw error;
		}

		await commitStagedInstall({
			target,
			pluginStaging,
			pluginSymlinkTarget: !args.copy ? src : undefined,
			hasExistingPlugin: Boolean(existingStat),
			linkedBinPath,
			cliTarget: args.linkBin ? cliTarget : undefined,
			hasExistingBin: Boolean(existingBinStat),
		});

		process.stdout.write(
			[
				`Installed pi-bro Antigravity plugin (${args.copy ? "copy" : "symlink"}) at:`,
				`  ${target}`,
				...(linkedBinPath ? [`Linked CLI binary:\n  ${linkedBinPath}`] : []),
				"",
				"Next steps:",
				"  1. Run `agy-bro doctor --plain` to verify backends and storage",
				"  2. Run `agy-bro config` to pick your preferred backend/model/effort",
				"  3. Open an Antigravity session; `about_user` and `bro_advisor` load automatically",
				"",
			].join("\n"),
		);
	});
}

export type StagedInstallOps = {
	target: string;
	pluginStaging?: string;
	pluginSymlinkTarget?: string;
	hasExistingPlugin: boolean;
	linkedBinPath?: string;
	binStaging?: string;
	cliTarget?: string;
	hasExistingBin?: boolean;
	rename?: typeof rename;
	rm?: typeof rm;
	lstat?: (path: string) => Promise<Stats>;
	symlink?: typeof symlink;
	mkdir?: typeof mkdir;
	readdir?: (path: string) => Promise<string[]>;
	readlink?: typeof readlink;
	link?: typeof link;
	open?: typeof open;
	rmdir?: typeof rmdir;
};

function samePathIdentity(
	a: Awaited<ReturnType<typeof lstat>> | undefined,
	b: Awaited<ReturnType<typeof lstat>> | undefined,
): boolean {
	return Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
}

export async function commitStagedInstall(ops: StagedInstallOps): Promise<void> {
	const renameOp = ops.rename ?? rename;
	const rmOp = ops.rm ?? rm;
	const lstatOp = ops.lstat ?? lstat;
	const symlinkOp = ops.symlink ?? symlink;
	const mkdirOp = ops.mkdir ?? mkdir;
	const readdirOp = ops.readdir ?? readdir;
	const readlinkOp = ops.readlink ?? readlink;
	const linkOp = ops.link ?? link;
	const openOp = ops.open ?? open;
	const rmdirOp = ops.rmdir ?? rmdir;
	let pluginBackup: string | undefined;
	let pluginBackupSymlinkTarget: string | undefined;
	let binBackup: string | undefined;
	let binBackupSymlinkTarget: string | undefined;
	let pluginBackedUp = false;
	let binBackedUp = false;
	let binReplaced = false;
	let binOwnedStat: Awaited<ReturnType<typeof lstat>> | undefined;
	let binOwnedSymlink = false;
	const createdDirs: Array<{ path: string; stat: Awaited<ReturnType<typeof lstat>> }> = [];
	const createdEntries: Array<{
		path: string;
		stat: Awaited<ReturnType<typeof lstat>>;
		parentDir: string;
		parentStat: Awaited<ReturnType<typeof lstat>>;
		symlinkTarget?: string;
	}> = [];

	const writeExclusiveFile = async (
		destPath: string,
		data: Buffer,
		mode: number,
		cleanupOnError = true,
		eexistMessage = `Plugin already exists at ${ops.target}. Pass --force to replace it.`,
		onOpened?: (stat: Awaited<ReturnType<typeof lstat>>) => void,
	): Promise<Awaited<ReturnType<typeof lstat>>> => {
		let handle: Awaited<ReturnType<typeof open>>;
		try {
			handle = await openOp(destPath, "wx", mode);
		} catch (openError) {
			if ((openError as NodeJS.ErrnoException).code === "EEXIST") {
				throw new Error(eexistMessage);
			}
			throw openError;
		}
		let closed = false;
		let committed = false;
		try {
			const fileStat = await handle.stat();
			onOpened?.(fileStat);
			await handle.writeFile(data);
			if (process.platform !== "win32") {
				await handle.chmod(mode);
			}
			try {
				await handle.close();
			} finally {
				closed = true;
			}
			committed = true;
			return fileStat;
		} catch (writeError) {
			if (!closed) {
				closed = true;
				await handle.close().catch(() => undefined);
			}
			if (!cleanupOnError) {
				throw new Error(
					`Incomplete file written at ${destPath} while installing plugin (copy left in place): ${errorMessage(writeError)}`,
				);
			}
			throw writeError;
		} finally {
			if (!closed) {
				await handle.close().catch(() => undefined);
			}
			if (!committed && cleanupOnError) {
				await rmOp(destPath, { force: true }).catch(() => undefined);
			}
		}
	};

	const restoreNonClobbering = async (
		backupPath: string,
		destPath: string,
		savedSymlinkTarget?: string,
		symlinkType?: "file" | "dir" | "junction",
	): Promise<void> => {
		const warnBackupRmFailure = (rmError: unknown): void => {
			process.stderr.write(
				`[pi-bro install] Restored ${destPath} but failed to remove backup ${backupPath}: ${errorMessage(rmError)}\n`,
			);
		};
		if (savedSymlinkTarget !== undefined) {
			await symlinkOp(savedSymlinkTarget, destPath, symlinkType);
			await rmOp(backupPath, { force: true }).catch(warnBackupRmFailure);
			return;
		}
		const backupStat = await lstatOp(backupPath);
		if (backupStat.isSymbolicLink()) {
			const linkTarget = await readlinkOp(backupPath);
			await symlinkOp(linkTarget, destPath, symlinkType);
			await rmOp(backupPath, { force: true }).catch(warnBackupRmFailure);
			return;
		}
		const restoreRegularFileExclusive = async (
			srcPath: string,
			targetPath: string,
			mode: number,
		): Promise<void> => {
			try {
				await linkOp(srcPath, targetPath);
				return;
			} catch (linkError) {
				const code = (linkError as NodeJS.ErrnoException).code;
				if (code === "EEXIST") {
					throw new Error(`Refusing to overwrite concurrent entry at ${targetPath}`);
				}
				if (code !== "EPERM" && code !== "EXDEV" && code !== "ENOTSUP" && code !== "EISDIR") {
					throw linkError;
				}
			}
			const data = await readFile(srcPath);
			await writeExclusiveFile(
				targetPath,
				data,
				mode,
				false,
				`Refusing to overwrite concurrent entry at ${targetPath}`,
			);
		};
		if (backupStat.isFile()) {
			await restoreRegularFileExclusive(backupPath, destPath, backupStat.mode & 0o777);
			await rmOp(backupPath, { force: true }).catch(warnBackupRmFailure);
			return;
		}
		if (backupStat.isDirectory()) {
			const restoreDirExclusive = async (srcDir: string, targetDir: string, dirMode: number): Promise<void> => {
				try {
					await mkdirOp(targetDir, 0o700);
				} catch (mkdirError) {
					if ((mkdirError as NodeJS.ErrnoException).code === "EEXIST") {
						throw new Error(`Refusing to overwrite concurrent entry at ${targetDir}`);
					}
					throw mkdirError;
				}
				const dirHandle = process.platform !== "win32"
					? await openOp(targetDir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
					: undefined;
				try {
					const createdDirStat = dirHandle ? await dirHandle.stat() : await lstatOp(targetDir);
					if (!createdDirStat.isDirectory()) {
						throw new Error(`Refusing to modify concurrently replaced directory at ${targetDir}`);
					}
					const assertDirUnchanged = async (): Promise<void> => {
						const cur = await lstatOp(targetDir).catch(() => undefined);
						if (!cur?.isDirectory() || !samePathIdentity(cur, createdDirStat)) {
							throw new Error(`Refusing to modify concurrently replaced directory at ${targetDir}`);
						}
					};
					const initialEntries = await readdirOp(targetDir).catch(() => undefined);
					if (!initialEntries || initialEntries.length !== 0) {
						throw new Error(`Refusing to modify concurrently replaced directory at ${targetDir}`);
					}
					await assertDirUnchanged();
					for (const entryName of await readdirOp(srcDir)) {
						await assertDirUnchanged();
						const srcEntry = join(srcDir, entryName);
						const destEntry = join(targetDir, entryName);
						const entryStat = await lstatOp(srcEntry);
						if (entryStat.isDirectory()) {
							await restoreDirExclusive(srcEntry, destEntry, entryStat.mode & 0o777);
						} else if (entryStat.isSymbolicLink()) {
							const linkTarget = await readlinkOp(srcEntry);
							try {
								await symlinkOp(linkTarget, destEntry);
							} catch (symlinkError) {
								if ((symlinkError as NodeJS.ErrnoException).code === "EEXIST") {
									throw new Error(`Refusing to overwrite concurrent entry at ${destEntry}`);
								}
								throw symlinkError;
							}
						} else if (entryStat.isFile()) {
							await restoreRegularFileExclusive(srcEntry, destEntry, entryStat.mode & 0o777);
						} else {
							throw new Error(`Refusing to restore non-regular entry: ${srcEntry}`);
						}
					}
					if (dirHandle) {
						await assertDirUnchanged();
						await dirHandle.chmod(dirMode);
					}
				} finally {
					await dirHandle?.close().catch(() => undefined);
				}
			};
			await restoreDirExclusive(backupPath, destPath, backupStat.mode & 0o777);
			await rmOp(backupPath, { recursive: true, force: true }).catch(warnBackupRmFailure);
			return;
		}
		throw new Error(`Refusing to restore non-regular backup at ${backupPath}`);
	};

	const createPluginSymlinkExclusive = async (linkTarget: string): Promise<void> => {
		try {
			await symlinkOp(
				linkTarget,
				ops.target,
				process.platform === "win32" ? "junction" : "dir",
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
			}
			throw error;
		}
	};

	const createBinSymlinkOrThrow = async (): Promise<void> => {
		try {
			await symlinkOp(ops.cliTarget!, ops.linkedBinPath!);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new Error(`Binary link already exists at ${ops.linkedBinPath}. Pass --force to replace it.`);
			}
			throw error;
		}
		binReplaced = true;
		binOwnedSymlink = true;
		binOwnedStat = await lstatOp(ops.linkedBinPath!).catch(() => undefined);
		if (ops.binStaging) await rmOp(ops.binStaging, { force: true }).catch(() => undefined);
	};

	const promoteBinStagingNonReplacing = async (): Promise<void> => {
		const existingBin = await lstatOp(ops.linkedBinPath!).catch((error) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		});
		if (existingBin) {
			throw new Error(`Binary link already exists at ${ops.linkedBinPath}. Pass --force to replace it.`);
		}
		binOwnedStat = await lstatOp(ops.binStaging!).catch(() => undefined);
		await renameOp(ops.binStaging!, ops.linkedBinPath!);
		binReplaced = true;
	};

	const copyRegularFileExclusive = async (
		srcEntry: string,
		destEntry: string,
		mode: number,
		srcStat: Awaited<ReturnType<typeof lstat>>,
		onCreated?: (stat: Awaited<ReturnType<typeof lstat>>) => void,
	): Promise<Awaited<ReturnType<typeof lstat>>> => {
		try {
			await linkOp(srcEntry, destEntry);
			onCreated?.(srcStat);
			return srcStat;
		} catch (linkError) {
			const code = (linkError as NodeJS.ErrnoException).code;
			if (code === "EEXIST") {
				throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
			}
			if (code !== "EPERM" && code !== "EXDEV" && code !== "ENOTSUP") {
				throw linkError;
			}
		}
		const data = await readFile(srcEntry);
		const tmpEntry = join(dirname(destEntry), `.pi-bro-entry-${randomUUID()}.tmp`);
		try {
			const tmpStat = await writeExclusiveFile(tmpEntry, data, mode, true);
			try {
				await linkOp(tmpEntry, destEntry);
				onCreated?.(tmpStat);
				return tmpStat;
			} catch (tmpLinkError) {
				const code = (tmpLinkError as NodeJS.ErrnoException).code;
				if (code === "EEXIST") {
					throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
				}
				if (code !== "EPERM" && code !== "EXDEV" && code !== "ENOTSUP") {
					throw tmpLinkError;
				}
			}
		} finally {
			await rmOp(tmpEntry, { force: true }).catch(() => undefined);
		}
		return await writeExclusiveFile(
			destEntry,
			data,
			mode,
			false,
			`Plugin already exists at ${ops.target}. Pass --force to replace it.`,
			onCreated,
		);
	};

	try {
		if (ops.linkedBinPath && (ops.cliTarget || ops.binStaging)) {
			if (ops.hasExistingBin) {
				const curBin = await lstatOp(ops.linkedBinPath).catch((error) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
					throw error;
				});
				if (curBin?.isDirectory()) {
					throw new Error(`${ops.linkedBinPath} is a directory; refusing to replace it.`);
				}
				if (curBin) {
					binBackup = join(dirname(ops.linkedBinPath), `.agy-bro-${randomUUID()}.bak`);
					await renameOp(ops.linkedBinPath, binBackup);
					binBackedUp = true;
					const backupStat = await lstatOp(binBackup);
					if (backupStat.isDirectory()) {
						throw new Error(`${ops.linkedBinPath} is a directory; refusing to replace it.`);
					}
					if (backupStat.isSymbolicLink()) {
						binBackupSymlinkTarget = await readlinkOp(binBackup);
					}
					if (ops.cliTarget) {
						await createBinSymlinkOrThrow();
					} else {
						await promoteBinStagingNonReplacing();
					}
				} else if (ops.cliTarget) {
					await createBinSymlinkOrThrow();
				} else {
					await promoteBinStagingNonReplacing();
				}
			} else if (ops.cliTarget) {
				await createBinSymlinkOrThrow();
			} else {
				await promoteBinStagingNonReplacing();
			}
		}

		const publishDirectoryExclusive = async (stagingDir: string, trackCreatedEntries: boolean): Promise<void> => {
			try {
				await mkdirOp(ops.target);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") {
					throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
				}
				throw error;
			}
			const createdDirStat = await lstatOp(ops.target).catch(() => undefined);
			const initialEntries = createdDirStat?.isDirectory()
				? await readdirOp(ops.target).catch(() => undefined)
				: undefined;
			if (!createdDirStat?.isDirectory() || !initialEntries || initialEntries.length !== 0) {
				throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
			}
			createdDirs.push({ path: ops.target, stat: createdDirStat });

			const copyExclusive = async (
				srcDir: string,
				destDir: string,
				destDirStat: Awaited<ReturnType<typeof lstat>>,
			): Promise<void> => {
				for (const entryName of await readdirOp(srcDir)) {
					const curDestStat = await lstatOp(destDir).catch(() => undefined);
					if (!curDestStat?.isDirectory() || !samePathIdentity(curDestStat, destDirStat)) {
						throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
					}
					const srcEntry = join(srcDir, entryName);
					const destEntry = join(destDir, entryName);
					const srcStat = await lstatOp(srcEntry);
					if (srcStat.isDirectory()) {
						try {
							await mkdirOp(destEntry);
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "EEXIST") {
								throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
							}
							throw error;
						}
						const subStat = await lstatOp(destEntry).catch(() => undefined);
						const subInitial = subStat?.isDirectory() ? await readdirOp(destEntry).catch(() => undefined) : undefined;
						if (!subStat?.isDirectory() || !subInitial || subInitial.length !== 0) {
							throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
						}
						createdDirs.push({ path: destEntry, stat: subStat });
						await copyExclusive(srcEntry, destEntry, subStat);
					} else if (srcStat.isSymbolicLink()) {
						const linkTarget = await readlinkOp(srcEntry);
						try {
							await symlinkOp(linkTarget, destEntry);
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code === "EEXIST") {
								throw new Error(`Plugin already exists at ${ops.target}. Pass --force to replace it.`);
							}
							throw error;
						}
						if (trackCreatedEntries) {
							const symStat = await lstatOp(destEntry).catch(() => undefined);
							if (symStat?.isSymbolicLink()) {
								createdEntries.push({
									path: destEntry,
									stat: symStat,
									parentDir: destDir,
									parentStat: destDirStat,
									symlinkTarget: linkTarget,
								});
							}
						}
					} else if (srcStat.isFile()) {
						await copyRegularFileExclusive(
							srcEntry,
							destEntry,
							srcStat.mode & 0o777,
							srcStat,
							trackCreatedEntries
								? (createdFileStat) => {
									createdEntries.push({
										path: destEntry,
										stat: createdFileStat,
										parentDir: destDir,
										parentStat: destDirStat,
									});
								}
								: undefined,
						);
					} else {
						throw new Error(`Refusing to install non-regular entry: ${srcEntry}`);
					}
				}
			};

			await copyExclusive(stagingDir, ops.target, createdDirStat);
			await rmOp(stagingDir, { recursive: true, force: true }).catch(() => undefined);
		};

		if (ops.hasExistingPlugin) {
			if (!ops.pluginSymlinkTarget) {
				await lstatOp(ops.pluginStaging!);
			}
			pluginBackup = join(dirname(ops.target), `.pi-bro-${randomUUID()}.bak`);
			await renameOp(ops.target, pluginBackup);
			pluginBackedUp = true;
			const pluginBackupStat = await lstatOp(pluginBackup).catch((err: NodeJS.ErrnoException) => {
				if (err.code === "ENOENT") return undefined;
				throw err;
			});
			if (pluginBackupStat?.isSymbolicLink()) {
				pluginBackupSymlinkTarget = await readlinkOp(pluginBackup);
			}
			if (ops.pluginSymlinkTarget) {
				await createPluginSymlinkExclusive(ops.pluginSymlinkTarget);
			} else {
				await publishDirectoryExclusive(ops.pluginStaging!, true);
			}
		} else if (ops.pluginSymlinkTarget) {
			await createPluginSymlinkExclusive(ops.pluginSymlinkTarget);
		} else {
			await publishDirectoryExclusive(ops.pluginStaging!, false);
		}

		if (pluginBackup) await rmOp(pluginBackup, { recursive: true, force: true }).catch(() => undefined);
		if (binBackup) await rmOp(binBackup, { force: true }).catch(() => undefined);
	} catch (error) {
		for (let i = createdEntries.length - 1; i >= 0; i -= 1) {
			const entry = createdEntries[i]!;
			const curParent = await lstatOp(entry.parentDir).catch(() => undefined);
			if (!curParent?.isDirectory() || !samePathIdentity(curParent, entry.parentStat)) continue;
			const cur = await lstatOp(entry.path).catch(() => undefined);
			const ownsEntry = samePathIdentity(cur, entry.stat)
				&& (entry.symlinkTarget === undefined || (
					Boolean(cur?.isSymbolicLink())
					&& (await readlinkOp(entry.path).catch(() => undefined)) === entry.symlinkTarget
				));
			if (ownsEntry) {
				await rmOp(entry.path, { force: true }).catch(() => undefined);
			}
		}
		for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
			const dir = createdDirs[i]!;
			const cur = await lstatOp(dir.path).catch(() => undefined);
			if (cur?.isDirectory() && samePathIdentity(cur, dir.stat)) {
				await rmdirOp(dir.path).catch(() => undefined);
			}
		}
		if (pluginBackedUp && pluginBackup) {
			await restoreNonClobbering(
				pluginBackup,
				ops.target,
				pluginBackupSymlinkTarget,
				process.platform === "win32" ? "junction" : "dir",
			).catch((restoreErr) => {
				process.stderr.write(
					`[pi-bro install] Preserved backup ${pluginBackup} because restoring ${ops.target} failed: ${errorMessage(restoreErr)}\n`,
				);
			});
		}
		if (binReplaced && ops.linkedBinPath) {
			const curBin = await lstatOp(ops.linkedBinPath).catch(() => undefined);
			const ownsBin = samePathIdentity(curBin, binOwnedStat)
				&& (!binOwnedSymlink || (
					Boolean(curBin?.isSymbolicLink())
					&& (await readlinkOp(ops.linkedBinPath).catch(() => undefined)) === ops.cliTarget
				));
			if (ownsBin) {
				await rmOp(ops.linkedBinPath, { force: true }).catch(() => undefined);
			}
		}
		if (binBackedUp && binBackup && ops.linkedBinPath) {
			await restoreNonClobbering(binBackup, ops.linkedBinPath, binBackupSymlinkTarget).catch((restoreErr) => {
				process.stderr.write(
					`[pi-bro install] Preserved backup ${binBackup} because restoring ${ops.linkedBinPath} failed: ${errorMessage(restoreErr)}\n`,
				);
			});
		}
		if (ops.pluginStaging) await rmOp(ops.pluginStaging, { recursive: true, force: true }).catch(() => undefined);
		if (ops.binStaging) await rmOp(ops.binStaging, { force: true }).catch(() => undefined);
		throw error;
	}
}

function readJsonName(filePath: string): string | undefined {
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
		return isRecord(parsed) && typeof parsed.name === "string" ? parsed.name : undefined;
	} catch {
		return undefined;
	}
}

async function runUninstall(args: ParsedCliArgs): Promise<void> {
	const target = pluginInstallTarget();
	const binLink = args.linkBin ? join(agyBinDir(), "agy-bro") : undefined;
	const lockPaths = await installLockPaths(target, binLink);

	await withInstallLocks(lockPaths, async () => {
		let st;
		try {
			st = await lstat(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}

		let binStat;
		if (binLink) {
			try {
				binStat = await lstat(binLink);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}

		// Preflight ownership of every requested target before deleting either one.
		if (st) {
			let ownedByBro = false;
			if (st.isSymbolicLink()) {
				const rawLink = await readlink(target).catch(() => "");
				const resolvedLink = rawLink ? resolve(dirname(target), rawLink) : "";
				ownedByBro = resolvedLink === pluginSourceDir()
					|| readJsonName(join(resolvedLink, "plugin.json")) === "pi-bro"
					|| (!existsSync(resolvedLink) && /(?:^|[\\/])pi-bro[\\/]plugins[\\/]antigravity$/.test(resolvedLink));
			} else {
				ownedByBro = readJsonName(join(target, "plugin.json")) === "pi-bro";
			}
			if (!ownedByBro && !args.force) {
				throw new Error(`${target} does not look like a pi-bro plugin install. Pass --force to remove it anyway.`);
			}
		}

		if (binLink && binStat) {
			if (binStat.isDirectory()) {
				throw new Error(`${binLink} is a directory; refusing to remove it.`);
			}
			let ownedByBro = false;
			if (binStat.isSymbolicLink()) {
				const rawLink = await readlink(binLink).catch(() => "");
				const resolvedLink = rawLink ? resolve(dirname(binLink), rawLink) : "";
				ownedByBro = resolvedLink === cliEntryTarget()
					|| (/[\\/]dist[\\/]antigravity[\\/]cli\.js$/.test(resolvedLink)
						&& readJsonName(join(dirname(resolvedLink), "../..", "package.json")) === "pi-bro")
					|| (!existsSync(resolvedLink) && /(?:^|[\\/])pi-bro[\\/]dist[\\/]antigravity[\\/]cli\.js$/.test(resolvedLink));
			}
			if (!ownedByBro && !args.force) {
				throw new Error(`${binLink} does not look like a pi-bro CLI symlink. Pass --force to remove it anyway.`);
			}
		}

		if (!st) {
			process.stdout.write(`pi-bro plugin is not installed at ${target}.\n`);
		} else {
			await rm(target, { recursive: true, force: true });
			process.stdout.write(`Removed pi-bro plugin from ${target}.\n`);
		}

		if (binLink) {
			if (!binStat) {
				process.stdout.write(`No CLI link found at ${binLink}.\n`);
			} else {
				await rm(binLink, { force: true });
				process.stdout.write(`Removed CLI link ${binLink}.\n`);
			}
		}
	});
}

function formatSessionLabel(session: LiveSessionRecord): string {
	return `${session.conversationId} (${session.status} · ${session.updatedAt.slice(0, 19).replace("T", " ")}) — ${session.cwd || "(no cwd)"}`;
}

async function pickLiveSessionInteractively(
	sessions: readonly LiveSessionRecord[],
	title = "Select Antigravity session",
): Promise<LiveSessionRecord | undefined> {
	const dummyManager = createAgySessionManager({ conversationId: "picker", cwd: process.cwd() });
	const { result } = await runWithAgyTui(async (ctx) => {
		const labels = sessions.map(formatSessionLabel);
		const picked = await ctx.ui.select(title, labels);
		if (!picked) return undefined;
		const index = labels.indexOf(picked);
		return index >= 0 ? sessions[index] : undefined;
	}, {
		cwd: process.cwd(),
		sessionManager: dummyManager,
	});
	return result;
}

type ResolvedCliSession = {
	conversationId?: string;
	transcriptPath?: string;
	cwd: string;
	sessionManager: AgySessionManager;
	persistPrivate: boolean;
};

function standaloneCliSession(cwd = process.cwd()): ResolvedCliSession {
	return {
		conversationId: undefined,
		transcriptPath: undefined,
		cwd,
		persistPrivate: false,
		sessionManager: createAgySessionManager({ conversationId: "standalone", sessionFile: undefined, cwd }),
	};
}

export async function resolveCliSession(
	args: ParsedCliArgs,
	options: {
		requireSession?: boolean;
		allowInteractivePicker?: boolean;
		allowCrossCwdFallback?: boolean;
		loadTranscript?: boolean;
		tolerateSessionErrors?: boolean;
	} = {},
): Promise<ResolvedCliSession> {
	const cwd = process.cwd();
	const shouldLoadTranscript = options.loadTranscript ?? true;
	const tolerateErrors = Boolean(options.tolerateSessionErrors);
	const readTranscriptSafe = async (path: string, optional: boolean) => {
		if (!shouldLoadTranscript) return [];
		try {
			return await readAgyTranscript(path, { optional });
		} catch (error) {
			if (tolerateErrors) return [];
			throw error;
		}
	};
	const readPrivateSafe = async (id: string) => {
		try {
			return await readPrivateEntries(id);
		} catch (error) {
			if (tolerateErrors) return [];
			throw error;
		}
	};

	if (args.sessionId) {
		if (!isValidConversationId(args.sessionId)) {
			throw new Error(`Invalid conversation ID: ${args.sessionId}`);
		}
		const live = tolerateErrors
			? await readLiveSession(args.sessionId).catch(() => undefined)
			: await readLiveSession(args.sessionId);
		const transcriptPath = args.transcriptPath ?? live?.transcriptPath;
		if (!transcriptPath && options.requireSession) {
			throw new Error(`No transcript found for session ${args.sessionId}. Pass --transcript <path> or check \`agy-bro sessions\`.`);
		}
		const transcriptEntries = transcriptPath
			? await readTranscriptSafe(transcriptPath, !args.transcriptPath)
			: [];
		const privateEntries = await readPrivateSafe(args.sessionId);
		const effectiveCwd = live?.cwd || cwd;
		return {
			conversationId: args.sessionId,
			transcriptPath,
			cwd: effectiveCwd,
			persistPrivate: true,
			sessionManager: createAgySessionManager({
				conversationId: args.sessionId,
				transcriptPath,
				cwd: effectiveCwd,
				transcriptEntries,
				initialPrivateEntries: privateEntries,
			}),
		};
	}

	if (args.transcriptPath) {
		const resolvedTranscript = resolve(args.transcriptPath);
		const transcriptEntries = await readTranscriptSafe(resolvedTranscript, false);
		return {
			conversationId: undefined,
			transcriptPath: resolvedTranscript,
			cwd,
			persistPrivate: false,
			sessionManager: createAgySessionManager({
				conversationId: "transcript",
				transcriptPath: resolvedTranscript,
				sessionFile: resolvedTranscript,
				cwd,
				transcriptEntries,
			}),
		};
	}

	const liveSessions = tolerateErrors
		? await listLiveSessions({ cwd, pruneStale: false }).catch(() => [])
		: await listLiveSessions({ cwd });
	const resolvedCwd = resolve(cwd);
	const cwdMatches = liveSessions.filter((item) => item.cwd && resolve(item.cwd) === resolvedCwd);
	const allowCrossCwd = options.allowCrossCwdFallback ?? Boolean(options.requireSession);
	const usingCrossCwd = cwdMatches.length === 0 && allowCrossCwd && liveSessions.length > 0;
	const candidates = cwdMatches.length ? cwdMatches : (usingCrossCwd ? liveSessions : []);

	let chosen: LiveSessionRecord | undefined;
	if (cwdMatches.length === 1) {
		chosen = cwdMatches[0];
	} else if (candidates.length > 0) {
		if (options.allowInteractivePicker && process.stdin.isTTY && process.stdout.isTTY) {
			chosen = await pickLiveSessionInteractively(
				candidates,
				usingCrossCwd ? "No session in current workspace — select another Antigravity session" : "Select Antigravity session",
			);
			if (!chosen) {
				throw new Error("Session selection cancelled.");
			}
		} else if (usingCrossCwd) {
			throw new Error(
				`No live Antigravity session found for ${resolvedCwd}. Pass --session <id> or --transcript <path> to target another workspace.`,
			);
		} else if (!options.requireSession && !options.allowInteractivePicker) {
			chosen = candidates[0];
		} else if (options.allowInteractivePicker) {
			throw new Error("Multiple live Antigravity sessions match; pass --session <id> or run in an interactive terminal.");
		} else {
			chosen = candidates[0];
		}
	}

	if (!chosen) {
		if (options.requireSession) {
			throw new Error(
				"No live Antigravity session found. Start an Antigravity session with the pi-bro plugin enabled, or pass --session <id> / --transcript <path>.",
			);
		}
		return standaloneCliSession(cwd);
	}

	const transcriptEntries = chosen.transcriptPath
		? await readTranscriptSafe(chosen.transcriptPath, true)
		: [];
	const privateEntries = await readPrivateSafe(chosen.conversationId);
	return {
		conversationId: chosen.conversationId,
		transcriptPath: chosen.transcriptPath,
		cwd: chosen.cwd || cwd,
		persistPrivate: true,
		sessionManager: createAgySessionManager({
			conversationId: chosen.conversationId,
			transcriptPath: chosen.transcriptPath,
			cwd: chosen.cwd || cwd,
			transcriptEntries,
			initialPrivateEntries: privateEntries,
		}),
	};
}

const REQUIRED_PLUGIN_FILES = [
	"plugin.json",
	"hooks.json",
	"mcp_config.json",
	join("dist", "hook.js"),
	join("dist", "mcp.js"),
] as const;

function missingPluginFiles(pluginDir: string): string[] {
	return REQUIRED_PLUGIN_FILES.filter((rel) => !existsSync(join(pluginDir, rel)));
}

export function buildAgyDoctorOptions(plain = false): DoctorReportOptions {
	return {
		configCommand: "agy-bro config",
		doctorCommand: "agy-bro doctor",
		preferencesCommand: "agy-bro preferences",
		advisorSteerCommand: "agy-bro advisor-steer",
		preferencesScopeLabel: "Simplify, Show, Elevate, Remember Me, and Overthink",
		capabilities: ["explain", "show", "btw", "advisor"],
		plain,
		allowPiBackend: false,
		advisorCheck: async () => {
			const installed = pluginInstallTarget();
			if (!existsSync(installed)) {
				return {
					ok: false,
					detail: `not installed at ${installed} (run \`agy-bro install\` to register ${ADVISOR_TOOL_NAME} and about_user)`,
				};
			}
			const missing = missingPluginFiles(installed);
			if (missing.length > 0) {
				return {
					ok: false,
					detail: `incomplete plugin at ${installed} (missing: ${missing.join(", ")}; run \`agy-bro install --force\`)`,
				};
			}
			return {
				ok: true,
				detail: `${ADVISOR_TOOL_NAME} and about_user configured in ${installed}`,
			};
		},
		extraChecks: async () => {
			const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
			const target = pluginInstallTarget();
			let pluginDetail = `not installed at ${target} (run \`agy-bro install\`)`;
			let pluginOk = false;
			try {
				const st = lstatSync(target);
				const mode = st.isSymbolicLink() ? `symlink -> ${await readlink(target)}` : "copied directory";
				const missing = missingPluginFiles(target);
				pluginOk = missing.length === 0;
				pluginDetail = pluginOk
					? `installed (${mode}) · manifests + hook.js + mcp.js present`
					: `installed at ${target}, but missing: ${missing.join(", ")}`;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					pluginOk = false;
					pluginDetail = errorMessage(error);
				}
			}
			checks.push({ name: "Antigravity plugin", ok: pluginOk, detail: pluginDetail });

			try {
				const store = await readMemoryStore();
				checks.push({
					name: "Shared memories",
					ok: true,
					detail: `${store.entries.length} entries in ${join(getAgySharedDir(), "bro-memories.json")}`,
				});
			} catch (error) {
				checks.push({ name: "Shared memories", ok: false, detail: errorMessage(error) });
			}

			try {
				const live = await listLiveSessions({ pruneStale: false });
				checks.push({
					name: "AGY state & live sessions",
					ok: true,
					detail: `${getAgyStateDir()} · ${live.length} tracked session${live.length === 1 ? "" : "s"}`,
				});
			} catch (error) {
				checks.push({
					name: "AGY state & live sessions",
					ok: false,
					detail: `${getAgyStateDir()}: ${errorMessage(error)}`,
				});
			}
			return checks;
		},
	};
}

function flushNotifications(notifications: ReadonlyArray<{ message: string; level: string }>): void {
	for (const item of notifications) {
		const stream = item.level === "error" || item.level === "warning" ? process.stderr : process.stdout;
		stream.write(`${item.message}\n`);
	}
}

export async function saveAgyShowThread(
	conversationId: string,
	snapshots: ReadonlyMap<string, string>,
	thread: ReturnType<typeof resolveShowThread>,
): Promise<boolean> {
	if (!snapshots.has(SHOW_SESSION_ENTRY) && !thread.turns.length && !thread.draft && !thread.transcript) {
		return false;
	}
	const payload = { thread };
	const serialized = JSON.stringify(payload);
	if (snapshots.get(SHOW_SESSION_ENTRY) === serialized) return false;
	await appendPrivateEntry(conversationId, SHOW_SESSION_ENTRY, payload);
	return true;
}

export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
	const args = parseCliArgs(argv);
	if (args.version) {
		process.stdout.write(`agy-bro ${readPackageVersion()}\n`);
		return;
	}
	if (args.command === "help") {
		printHelp();
		return;
	}
	if (args.command === "install") {
		await runInstall(args);
		return;
	}
	if (args.command === "uninstall") {
		await runUninstall(args);
		return;
	}
	if (args.command === "sessions") {
		const live = await listLiveSessions({ cwd: process.cwd() });
		if (!live.length) {
			process.stdout.write(`No live Antigravity sessions tracked under ${getAgyStateDir()}.\n`);
			return;
		}
		for (const item of live) {
			process.stdout.write(`${formatSessionLabel(item)}\n  transcript: ${item.transcriptPath || "(none)"}\n`);
		}
		return;
	}

	if (args.command === "doctor") {
		const resolved = await resolveCliSession(args, {
			requireSession: false,
			allowInteractivePicker: false,
			loadTranscript: false,
			tolerateSessionErrors: true,
		});
		const usePlain = args.plain || !process.stdin.isTTY || !process.stdout.isTTY;
		const doctorOptions = buildAgyDoctorOptions(usePlain);
		if (usePlain) {
			const { pi } = createAgyExtensionApi({ cwd: resolved.cwd, sessionManager: resolved.sessionManager });
			const fakeCtx = {
				mode: "text",
				hasUI: false,
				cwd: resolved.cwd,
				sessionManager: resolved.sessionManager,
				modelRegistry: undefined,
				ui: { notify() {}, theme: createAgyTheme() },
			} as unknown as ExtensionCommandContext;
			const report = await doctorReport(pi, fakeCtx, new AbortController().signal, doctorOptions);
			process.stdout.write(`${report}\n`);
			return;
		}
		const { notifications } = await runWithAgyTui(
			(ctx, pi) =>
				showBroModal(ctx, {
					loadingText: "Checking Bro setup…",
					retryable: true,
					retryLabel: "check again",
					run: async (signal) => ({ text: await doctorReport(pi, ctx, signal, doctorOptions) }),
				}),
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "mode") {
		const requested = args.positionals[0];
		if (args.positionals.length > 1 || (requested && !parseBroMode(requested))) {
			throw new Error("Use `agy-bro mode` or `agy-bro mode <brief|balanced|faithful>`.");
		}
		const settings = await readSettings();
		let selected = parseBroMode(requested);
		if (!selected) {
			if (!process.stdin.isTTY || !process.stdout.isTTY) {
				process.stdout.write(`Current mode: ${settings.mode}\nUsage: agy-bro mode <brief|balanced|faithful>\n`);
				return;
			}
			const dummy = standaloneCliSession();
			const modes = [...BRO_MODES].sort((a, b) => Number(b === settings.mode) - Number(a === settings.mode));
			const choices = modes.map((mode) => `${mode}${mode === settings.mode ? " (current)" : ""}`);
			const { result: picked } = await runWithAgyTui(
				async (ctx) => ctx.ui.select(`Bro mode (current: ${settings.mode})`, choices),
				{ cwd: dummy.cwd, sessionManager: dummy.sessionManager },
			);
			if (!picked) return;
			selected = modes[choices.indexOf(picked)];
		}
		if (!selected) return;
		await writeSettings({ ...settings, mode: selected });
		process.stdout.write(`Bro mode: ${selected}\n`);
		return;
	}

	if (args.command === "preferences") {
		assertInteractiveTty("preferences");
		const resolved = standaloneCliSession();
		const { notifications } = await runWithAgyTui(
			(ctx) => showPreferencesModal(ctx),
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "config") {
		assertInteractiveTty("config");
		const resolved = await resolveCliSession(args, {
			requireSession: false,
			allowInteractivePicker: false,
			loadTranscript: false,
			tolerateSessionErrors: true,
		});
		const doctorOptions = buildAgyDoctorOptions(false);
		const { notifications } = await runWithAgyTui(
			(ctx, pi) =>
				showBroConfigModal(ctx, pi, {
					allowPiBackend: false,
					navigation: {
						allowedFeatures: new Set(["explain", "show", "btw", "advisor"]),
						hideAdvisorSteer: true,
					},
					doctorOptions,
				}),
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "advisor-steer") {
		if (args.transcriptPath && !args.sessionId) {
			throw new Error(
				`\`--transcript\` without \`--session\` is read-only and cannot save per-session steering. Pass \`--session <id>\` or edit durable steering in ${advisorSteeringFile()}.`,
			);
		}
		assertInteractiveTty("advisor-steer");
		const resolved = await resolveCliSession(args, { requireSession: true, allowInteractivePicker: true });
		if (!resolved.persistPrivate || !resolved.conversationId) {
			throw new Error("Per-session advisor steering requires a tracked Antigravity session (`--session <id>`).");
		}
		const { notifications } = await runWithAgyTui(
			(ctx, pi) => showAdvisorSteerModal(ctx, pi),
			{
				cwd: resolved.cwd,
				sessionManager: resolved.sessionManager,
				onAppendEntry: async (type, data) => { await appendPrivateEntry(resolved.conversationId!, type, data); },
			},
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "overthink") {
		assertInteractiveTty("overthink");
		const resolved = await resolveCliSession(args, { requireSession: true, allowInteractivePicker: true });
		const { notifications } = await runWithAgyTui(
			(ctx, pi) => openAgyOverthinkModal(ctx, pi),
			{
				cwd: resolved.cwd,
				sessionManager: resolved.sessionManager,
				onAppendEntry: resolved.persistPrivate && resolved.conversationId
					? async (type, data) => { await appendPrivateEntry(resolved.conversationId!, type, data); }
					: undefined,
			},
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "elevate") {
		assertInteractiveTty("elevate");
		const resolved = await resolveCliSession(args, {
			requireSession: false,
			allowInteractivePicker: true,
			allowCrossCwdFallback: false,
		});
		const initial = args.positionals.join(" ");
		const { notifications } = await runWithAgyTui(
			(ctx) => openElevateModal(ctx, initial),
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "remember-me") {
		assertInteractiveTty("remember-me");
		const resolved = await resolveCliSession(args, {
			requireSession: false,
			allowInteractivePicker: true,
			allowCrossCwdFallback: false,
		});
		const initial = args.positionals.join(" ");
		const { notifications } = await runWithAgyTui(
			(ctx) => openRememberModal(ctx, initial),
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);
		flushNotifications(notifications);
		return;
	}

	if (args.command === "show") {
		assertInteractiveTty("show");
		const rawValue = args.positionals.join(" ").trim();
		const parsed = parseShowArguments(rawValue);
		if (parsed.invalid) {
			throw new Error("Use `agy-bro show [n-turns] [query]`.");
		}
		const initial = rawValue
			? { turns: parsed.requested === undefined ? undefined : Number(parsed.requested), steering: parsed.steering }
			: undefined;
		const resolved = await resolveCliSession(args, {
			requireSession: true,
			allowInteractivePicker: true,
		});
		const branch = resolved.sessionManager.getBranch();
		const snapshots = new Map<string, string>();
		const thread = resolveShowThread(restorePrivateBroState(branch, snapshots).show);

		const { notifications } = await runWithAgyTui(
			async (ctx) => {
				await openShowModal(ctx, thread, initial);
			},
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);
		if (resolved.persistPrivate && resolved.conversationId) {
			await saveAgyShowThread(resolved.conversationId, snapshots, thread);
		}
		flushNotifications(notifications);
		return;
	}

	if (args.command === "simplify") {
		assertInteractiveTty("simplify");
		const first = (args.positionals[0] ?? "").trim();
		const rest = args.positionals.slice(1).join(" ").trim();
		const initial = first ? parseSimplifyRequest(first.toLowerCase(), rest) : undefined;
		if (initial?.kind === "invalid") {
			throw new Error(initial.message);
		}
		const isExplicitNonSessionInput =
			Boolean(initial && initial.kind !== "latest") && !args.sessionId && !args.transcriptPath;
		const resolved = isExplicitNonSessionInput
			? standaloneCliSession(process.cwd())
			: await resolveCliSession(args, {
					requireSession: initial?.kind === "latest",
					allowInteractivePicker: !initial || initial.kind === "latest",
					allowCrossCwdFallback: initial?.kind === "latest",
				});
		const branch = resolved.sessionManager.getBranch();
		const snapshots = new Map<string, string>();
		const simplifyState = restorePrivateBroState(branch, snapshots).simplify;
		const hadResult = Boolean(simplifyState.result);
		const submitted = initial
			? initial.kind === "latest"
				? "/simplify"
				: `/${args.positionals.join(" ")}`
			: undefined;

		const { notifications } = await runWithAgyTui(
			async (ctx) => {
				await openSimplifyWorkflow(ctx, simplifyState, initial, submitted);
			},
			{ cwd: resolved.cwd, sessionManager: resolved.sessionManager },
		);

		if (
			resolved.persistPrivate &&
			resolved.conversationId &&
			(snapshots.has(SIMPLIFY_SESSION_ENTRY) || hadResult || simplifyState.result || simplifyState.draft)
		) {
			const payload = { state: simplifyState };
			const serialized = JSON.stringify(payload);
			if (snapshots.get(SIMPLIFY_SESSION_ENTRY) !== serialized) {
				await appendPrivateEntry(resolved.conversationId, SIMPLIFY_SESSION_ENTRY, payload);
			}
		}
		flushNotifications(notifications);
		return;
	}

	throw new Error(`Unknown command: ${args.command}. Run \`agy-bro --help\`.`);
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
		await runCli();
	} catch (error) {
		process.stderr.write(`agy-bro: ${errorMessage(error)}\n`);
		process.exitCode = 1;
	} finally {
		await stopActiveBackendExecutions().catch(() => undefined);
	}
}
