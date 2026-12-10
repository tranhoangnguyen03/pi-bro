import type { BackendAccess, BackendFeature } from "./contract.ts";

// Zero-SDK Pi host helpers so settings.ts, backend.ts, and doctor.ts can run in standalone
// environments without loading @earendil-works/pi-coding-agent or @earendil-works/pi-ai.

export type PiRegistryLike = {
	find(provider: string, modelId: string): (PiPhysicalModel & { api?: string; provider?: string; id?: string }) | undefined;
	getAll(): Array<PiPhysicalModel & { api?: string; provider: string; id: string }>;
	getAvailable(): Array<PiPhysicalModel & { api?: string; provider: string; id: string }>;
	getProvider(provider: string): unknown;
	getProviderAuthStatus(provider: string): unknown;
	getProviderAuth(provider: string): Promise<unknown>;
	hasConfiguredAuth(model: unknown): boolean;
	isUsingOAuth(model: unknown): boolean;
	streamSimple(...args: unknown[]): unknown;
};

export type PiHostContext = {
	modelRegistry: PiRegistryLike;
	scopedModels?: ReadonlyArray<{ model: { provider: string; id: string }; thinkingLevel?: string }>;
	model?: { provider: string; id: string; reasoning?: boolean };
	isProjectTrusted?: () => boolean;
};

export type PiPhysicalModel = {
	api?: string;
	provider?: string;
	id?: string;
	reasoning?: boolean;
	thinkingLevelMap?: Record<string, unknown>;
};

let currentPiHost: PiHostContext | undefined;

export function setPiHostContext(host: PiHostContext | undefined): void {
	currentPiHost = host;
}

export function getPiHostContext(): PiHostContext | undefined {
	return currentPiHost;
}

export const PI_EXCLUDED_TOOLS = ["bro_advisor", "external_delegate", "external_workflow", "mcp__*"];

/** Tools a Pi session may use for a given feature/access pair. Empty means "no tools at all". */
export function piToolAllowlist(feature: BackendFeature, access: BackendAccess): { tools: string[]; excludeTools?: string[] } {
	if (feature === "advisor" || access === "workspace-full") {
		return { tools: ["read", "bash", "edit", "write"], excludeTools: [...PI_EXCLUDED_TOOLS] };
	}
	if (feature === "review") return { tools: ["read", "grep", "find", "ls"] };
	// explain, show, elevate and restricted btw only ever see the prompt.
	return { tools: [] };
}

export function piScopedThinkingLevel(
	scoped: readonly { model: { provider: string; id: string }; thinkingLevel?: string }[] | undefined,
	providerId: string,
	modelId: string,
): string | undefined {
	return scoped?.find((entry) => entry.model.provider === providerId && entry.model.id === modelId)?.thinkingLevel;
}

/** The physical model a stored `pi` selection names, or undefined when it is unknown/virtual. */
export function piPhysicalModel(
	registry: { find?(p: string, id: string): unknown; getModel?(p: string, id: string): unknown } | undefined,
	providerId: string,
	modelId: string,
): PiPhysicalModel | undefined {
	if (!registry || !providerId || !modelId) return undefined;
	const model = typeof registry.find === "function"
		? registry.find(providerId, modelId)
		: typeof registry.getModel === "function"
			? registry.getModel(providerId, modelId)
			: undefined;
	if (!model) return undefined;
	if ((model as { api?: string }).api === "pi-virtual") return undefined;
	return model as PiPhysicalModel;
}

/** Splits a stored Pi model string on the FIRST "/" only, so IDs containing slashes survive. */
export function splitPiModel(model: string): { providerId: string; modelId: string } | undefined {
	const separator = model.indexOf("/");
	if (separator <= 0 || separator === model.length - 1) return undefined;
	return { providerId: model.slice(0, separator), modelId: model.slice(separator + 1) };
}

const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function supportedThinkingLevels(model: PiPhysicalModel): string[] {
	if (!model.reasoning) return ["off"];
	return THINKING_ORDER.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

export function piEffectiveEffort(model: PiPhysicalModel | undefined, effort: string): string {
	if (!model || effort === "default") return effort;
	const available = supportedThinkingLevels(model);
	if (available.includes(effort)) return effort;
	const requestedIndex = THINKING_ORDER.indexOf(effort as (typeof THINKING_ORDER)[number]);
	if (requestedIndex === -1) return available[0] ?? "off";
	for (let i = requestedIndex; i < THINKING_ORDER.length; i++) {
		const candidate = THINKING_ORDER[i]!;
		if (available.includes(candidate)) return candidate;
	}
	for (let i = requestedIndex - 1; i >= 0; i--) {
		const candidate = THINKING_ORDER[i]!;
		if (available.includes(candidate)) return candidate;
	}
	return available[0] ?? "off";
}
