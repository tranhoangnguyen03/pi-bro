import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export type BroPathsConfig = {
	sharedDir?: () => string;
	stateDir?: () => string;
};

export function expandHomeDir(value: string, env: NodeJS.ProcessEnv = process.env): string {
	const trimmed = value.trim();
	const home = env.HOME || homedir();
	if (trimmed === "~") return home;
	if (trimmed.startsWith("~/") || (process.platform === "win32" && trimmed.startsWith("~\\"))) {
		return join(home, trimmed.slice(2));
	}
	return isAbsolute(trimmed) ? trimmed : resolve(trimmed);
}

function defaultAgentDir(): string {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	if (configured) return expandHomeDir(configured);
	return join(homedir(), ".pi", "agent");
}

let customSharedDir: (() => string) | undefined;
let customStateDir: (() => string) | undefined;

/** Configure explicit storage roots for hosts (e.g. Pi's getAgentDir or AGY shared ~/.pi/agent vs ~/.pi/agent/bro-agy). */
export function configureBroPaths(config: BroPathsConfig): void {
	customSharedDir = config.sharedDir;
	customStateDir = config.stateDir;
}

/** Shared cross-host personal data directory (memories, preferences, durable advisor steering). */
export function getSharedDir(): string {
	return customSharedDir ? customSharedDir() : defaultAgentDir();
}

/** Host-scoped state directory (settings, overthink defaults, review records, session sidecars). */
export function getStateDir(): string {
	return customStateDir ? customStateDir() : defaultAgentDir();
}
