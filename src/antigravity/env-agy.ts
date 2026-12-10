import { homedir } from "node:os";
import { join } from "node:path";
import { setAllowPiBackend } from "../backend.ts";
import { configureBroPaths, expandHomeDir } from "../paths.ts";

export function getAgySharedDir(): string {
	const configured = process.env.PI_CODING_AGENT_DIR?.trim();
	if (configured) return expandHomeDir(configured);
	return join(homedir(), ".pi", "agent");
}

export function getAgyStateDir(): string {
	const configured = process.env.PI_BRO_AGY_DIR?.trim();
	if (configured) return expandHomeDir(configured);
	return join(getAgySharedDir(), "bro-agy");
}

export function getAgyLiveDir(): string {
	return join(getAgyStateDir(), "sessions", "live");
}

export function getAgySessionsDir(): string {
	return join(getAgyStateDir(), "sessions");
}

configureBroPaths({
	sharedDir: getAgySharedDir,
	stateDir: getAgyStateDir,
});
setAllowPiBackend(false);
