import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	type BackendSelection,
	AGY_EFFORTS,
	agySelection,
	CLAUDE_EFFORTS,
	getPiHostContext,
	CODEX_EFFORTS,
	PI_EFFORTS,
	piPhysicalModel,
} from "./backend.ts";
import { type BroMode, DEFAULT_BRO_MODE, MAX_PREFERENCES_CHARS, parseBroMode } from "./prompt.ts";
import { errorMessage, isRecord } from "./util.ts";

export const EFFORTS = ["default", ...AGY_EFFORTS] as const;
export const BACKENDS = ["agy", "claude", "codex", "pi"] as const;
export type BackendName = (typeof BACKENDS)[number];
export type BroEffort = "default" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type AgyEffort = (typeof AGY_EFFORTS)[number];
export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];
export { AGY_EFFORTS, CODEX_EFFORTS, PI_EFFORTS };
export type CodexEffort = (typeof CODEX_EFFORTS)[number];
export type PiEffort = (typeof PI_EFFORTS)[number];

export const CAPABILITIES = ["explain", "show", "btw", "advisor", "review"] as const;
export type Capability = (typeof CAPABILITIES)[number];
export const CAPABILITY_LABELS: Record<Capability, string> = {
	explain: "Explain",
	show: "Show",
	btw: "Btw",
	advisor: "Advisor",
	review: "Guided review",
};

export type ModelEffortPair = { backend?: BackendName; model: string; effort: BroEffort };
export type BroSettings = {
	backend?: BackendName;
	model: string;
	effort: BroEffort;
	mode: BroMode;
	showTurns: number;
	overrides: Partial<Record<Capability, ModelEffortPair>>;
};

export const CLAUDE_MODELS = [
	{ id: "sonnet", label: "Claude Sonnet" },
	{ id: "opus", label: "Claude Opus" },
] as const;

export type CodexModelChoice = {
	value: string;
	label: string;
};

export type AgyModelFamily = {
	id: string;
	label: string;
	efforts: AgyEffort[];
	variants: Array<{ id: string; effort?: AgyEffort }>;
};

export const DEFAULT_SHOW_TURNS = 1;

export function parseBackend(value: unknown, context: string): BackendName {
	if (typeof value !== "string" || !BACKENDS.some((backend) => backend === value)) {
		throw new Error(`${context} backend must be "agy", "claude", "codex", or "pi".`);
	}
	return value as BackendName;
}

export function isAgyEffort(effort: unknown): effort is AgyEffort | "default" {
	return EFFORTS.some((item) => item === effort);
}

export function isClaudeEffort(effort: unknown): effort is ClaudeEffort | "default" {
	return effort === "default" || CLAUDE_EFFORTS.some((item) => item === effort);
}

export function isCodexEffort(effort: unknown): effort is CodexEffort | "default" {
	return effort === "default" || CODEX_EFFORTS.some((item) => item === effort);
}

// The in-process Pi backend accepts the whole BroEffort range; createAgentSession clamps it to
// what the chosen physical model actually supports.
export function isPiEffort(effort: unknown): effort is BroEffort {
	return effort === "default" || PI_EFFORTS.some((item) => item === effort);
}

// Sonnet/opus aliases resolve case-insensitively; any other non-empty string passes
// through untouched as an explicit user-entered model ID.
export function resolveClaudeModel(input: string): string {
	const trimmed = input.trim();
	if (!trimmed) throw new Error("Claude model must be a non-empty model ID (sonnet, opus, or an explicit model ID).");
	const alias = CLAUDE_MODELS.find((model) => model.id === trimmed.toLowerCase());
	return alias ? alias.id : trimmed;
}

// Codex models are discovered live from Codex's local models_cache.json, and any
// non-empty string passes through untouched as an explicit model ID.
export function resolveCodexModel(input: string): string {
	const trimmed = input.trim();
	if (!trimmed) throw new Error("Codex model must be a non-empty model ID.");
	return trimmed;
}

// Pi models are physical registry entries addressed as a non-empty "<provider>/<id>" pair;
// only the first "/" separates the two so model IDs containing slashes survive intact.
export function resolvePiModel(input: string): string {
	const trimmed = input.trim();
	const separator = trimmed.indexOf("/");
	if (separator <= 0 || separator === trimmed.length - 1) {
		throw new Error("Pi model must be a non-empty <provider>/<id> pair from your Pi model catalog.");
	}
	return trimmed;
}

export type ExternalBackend = "claude" | "codex" | "pi";

export interface ExternalBackendMeta {
	readonly name: ExternalBackend;
	readonly label: string;
	readonly prefix: string;
	readonly efforts: readonly BroEffort[];
	readonly models: readonly { id: string; label: string }[];
	readonly effortHelp: string;
	isEffort(effort: unknown): effort is BroEffort;
	resolveModel(input: string): string;
	/** How this backend's stored model reads in the config list. Defaults to `prefix + model`. */
	displayModel?(model: string): string;
}

export const EXTERNAL_BACKENDS: Record<ExternalBackend, ExternalBackendMeta> = {
	claude: {
		name: "claude",
		label: "Claude",
		prefix: "claude:",
		efforts: CLAUDE_EFFORTS,
		models: CLAUDE_MODELS,
		effortHelp: '"default", "low", "medium", "high", "xhigh", or "max"',
		isEffort: isClaudeEffort,
		resolveModel: resolveClaudeModel,
	},
	codex: {
		name: "codex",
		label: "Codex",
		prefix: "codex:",
		efforts: CODEX_EFFORTS,
		models: [],
		effortHelp: '"default", "low", "medium", "high", "xhigh", or "max"',
		isEffort: isCodexEffort,
		resolveModel: resolveCodexModel,
	},
	// Pi models are addressed by "<provider>/<id>" and resolved live from the host registry,
	// so there are no fixed seed models and no prefix form. The `pi:` prefix is only the transport
	// tag the picker uses to carry the choice back into applyModelChange; the stored and displayed
	// value is the bare "<provider>/<id>".
	pi: {
		name: "pi",
		label: "Pi",
		prefix: "pi:",
		efforts: PI_EFFORTS,
		models: [],
		effortHelp: '"default", "minimal", "low", "medium", "high", "xhigh", or "max"',
		isEffort: isPiEffort,
		resolveModel: resolvePiModel,
		displayModel: (model) => model,
	},
};

/** The config-list text for a backend's stored model, using the backend's own display rule. */
export function externalModelDisplay(backend: ExternalBackend, model: string): string {
	const meta = EXTERNAL_BACKENDS[backend];
	return meta.displayModel ? meta.displayModel(model) : `${meta.prefix}${model}`;
}

// Narrows a BackendName to one that has an EXTERNAL_BACKENDS catalog entry. Agy is the only
// backend without one, so this is exactly "not Agy" and keeps index lookups type-safe.
export function isExternalBackend(backend: BackendName): backend is ExternalBackend {
	return backend !== "agy";
}

export function parseBackendOption(value: string): { backend: ExternalBackend; id: string } | undefined {
	for (const meta of Object.values(EXTERNAL_BACKENDS)) {
		if (value.startsWith(meta.prefix) && value.length > meta.prefix.length) {
			return { backend: meta.name, id: value.slice(meta.prefix.length) };
		}
	}
	return undefined;
}

// A single selectable Pi model: a physical, deduplicated "<provider>/<id>" entry.
export interface PiModelChoice {
	/** Canonical "<provider>/<id>" value stored in settings. */
	value: string;
	/** Human label for the picker. */
	label: string;
}

/** Builds the `value` for a Pi model, splitting on the first "/" only. */
export function piModelValue(providerId: string, modelId: string): string {
	return `${providerId}/${modelId}`;
}

// Turns resolved scoped-model entries (or registry models) into deduplicated, physical-only choices.
// Models reported as "pi-virtual" are dropped: they route elsewhere at request time and cannot be
// driven as a standalone in-process session.
export function toPiModelChoices(
	entries: readonly { model: { provider: string; id: string; name?: string; api?: string } }[],
): PiModelChoice[] {
	const seen = new Set<string>();
	const choices: PiModelChoice[] = [];
	for (const { model } of entries) {
		if (model.api === "pi-virtual") continue;
		const value = piModelValue(model.provider, model.id);
		if (seen.has(value)) continue;
		seen.add(value);
		choices.push({ value, label: model.name ? `${model.name} · ${value}` : value });
	}
	return choices;
}

const AGY_EFFORT_HELP = '"default", "low", "medium", "high", "xhigh", or "max"';

export function parseModelEffortPair(value: unknown, context: string): ModelEffortPair {
	if (!isRecord(value) || typeof value.model !== "string" || !value.model.trim()) {
		throw new Error(`${context} must contain a model and effort set to ${AGY_EFFORT_HELP}.`);
	}
	const backend = value.backend === undefined ? undefined : parseBackend(value.backend, context);
	if (backend && backend in EXTERNAL_BACKENDS) {
		const meta = EXTERNAL_BACKENDS[backend as ExternalBackend];
		if (!meta.isEffort(value.effort)) {
			throw new Error(`${context} must contain a model and effort set to ${meta.effortHelp}.`);
		}
		return { backend, model: value.model.trim(), effort: value.effort };
	}
	if (!isAgyEffort(value.effort)) {
		throw new Error(`${context} must contain a model and effort set to ${AGY_EFFORT_HELP}.`);
	}
	const pair: ModelEffortPair = { model: value.model.trim(), effort: value.effort };
	if (backend !== undefined) pair.backend = backend;
	return pair;
}

export function parseOverrides(value: unknown): Partial<Record<Capability, ModelEffortPair>> {
	if (value === undefined) return {};
	if (!isRecord(value)) throw new Error("Settings overrides must be an object.");
	const overrides: Partial<Record<Capability, ModelEffortPair>> = {};
	for (const capability of CAPABILITIES) {
		if (value[capability] === undefined) continue;
		overrides[capability] = parseModelEffortPair(value[capability], `Settings overrides.${capability}`);
	}
	return overrides;
}

export function parseBroSettings(value: unknown): BroSettings {
	if (!isRecord(value)) {
		throw new Error(`Settings must contain a model and effort set to ${AGY_EFFORT_HELP}.`);
	}
	// v2 disk shape: { version: 2, default: { backend, model, effort }, mode, showTurns, overrides }.
	// Reads never rewrite: a legacy flat file keeps parsing into backend-less (Agy) settings.
	if (value.version !== undefined && value.version !== 2) throw new Error(`Unsupported settings version ${JSON.stringify(value.version)}.`);
	if (value.version === 2 && value.default === undefined) throw new Error("Settings version 2 requires default.");

	const isV2 = value.default !== undefined;
	if (isV2 && !isRecord(value.default)) {
		throw new Error("Settings default must contain a model and effort.");
	}
	const pair = parseModelEffortPair(isV2 ? value.default : value, isV2 ? "Settings default" : "Settings");

	const mode = value.mode === undefined ? DEFAULT_BRO_MODE : parseBroMode(value.mode);
	if (!mode) throw new Error('Settings mode must be "brief", "balanced", or "faithful".');

	const showTurns = value.showTurns === undefined ? DEFAULT_SHOW_TURNS : value.showTurns;
	if (typeof showTurns !== "number" || !Number.isInteger(showTurns) || showTurns < 1) {
		throw new Error("Settings showTurns must be a positive whole number of turns.");
	}

	const overrides = parseOverrides(value.overrides);
	const settings: BroSettings = { model: pair.model, effort: pair.effort, mode, showTurns, overrides };
	if (pair.backend !== undefined) settings.backend = pair.backend;
	return settings;
}

export function applyModelChange(
	currentPair: ModelEffortPair,
	newValue: string,
	families: readonly AgyModelFamily[],
): ModelEffortPair | undefined {
	const switched = parseBackendOption(newValue);
	if (switched !== undefined) {
		const meta = EXTERNAL_BACKENDS[switched.backend];
		const isSameBackend = currentPair.backend === switched.backend;
		const effort = isSameBackend && meta.isEffort(currentPair.effort) ? currentPair.effort : "default";
		return { backend: switched.backend, model: meta.resolveModel(switched.id), effort };
	}

	const family = families.find((item) => item.id === newValue || item.variants.some((variant) => variant.id === newValue));
	const isCurrentAgy = (currentPair.backend ?? "agy") === "agy";
	if (!family) {
		const trimmed = newValue.trim();
		if (!trimmed) return undefined;
		return {
			model: trimmed,
			effort: isCurrentAgy && isAgyEffort(currentPair.effort) ? currentPair.effort : "default",
		};
	}

	// If the user explicitly entered a variant ID (e.g. "gemini-neon-xhigh"), honor its effort.
	const explicitVariant = family.variants.find((variant) => variant.id === newValue && variant.effort !== undefined);
	if (explicitVariant?.effort) {
		return { model: family.id, effort: explicitVariant.effort };
	}

	// Resolve current pair first so variant suffixes (e.g. gemini-a-high) resolve to their canonical effort
	const resolved = resolveModelEffort(currentPair, families as AgyModelFamily[]);
	const effectiveEffort = (isCurrentAgy && resolved.family) ? resolved.pair.effort : currentPair.effort;

	const keepCurrent = isCurrentAgy && (
		effectiveEffort === "default"
			? !family.efforts.length
			: family.efforts.includes(effectiveEffort as AgyEffort)
	);

	return {
		model: family.id,
		effort: keepCurrent ? effectiveEffort : preferredEffort(family),
	};
}

export function applyEffortChange(
	currentPair: ModelEffortPair,
	newValue: string,
	families: readonly AgyModelFamily[],
): ModelEffortPair | undefined {
	const backend = currentPair.backend ?? "agy";
	if (backend in EXTERNAL_BACKENDS) {
		const meta = EXTERNAL_BACKENDS[backend as ExternalBackend];
		if (!meta.isEffort(newValue)) return undefined;
		return { backend: meta.name, model: currentPair.model, effort: newValue };
	}

	// Canonicalize Agy model to family ID to prevent detached variant suffixes
	const resolved = resolveModelEffort(currentPair, families as AgyModelFamily[]);
	return {
		model: resolved.family?.id ?? currentPair.model,
		effort: newValue as BroEffort,
	};
}

export function capabilityOverride(settings: BroSettings, capability: Capability): ModelEffortPair | undefined {
	return settings.overrides[capability];
}

export function capabilityPair(settings: BroSettings, capability: Capability): ModelEffortPair {
	return capabilityOverride(settings, capability) ?? { ...(settings.backend ? { backend: settings.backend } : {}), model: settings.model, effort: settings.effort };
}

// An override always pins both model and effort together (never just one), so a capability's
// setting is either fully inherited or fully its own — no partial-inheritance edge cases.
//
// An override is cleared ONLY by an explicit "Default" selection (pair === undefined), never
// automatically because it happens to match the shared default: a user who deliberately pins a
// capability to the same model as the shared default wants it to STAY on that model even if the
// shared default changes later.
export function withCapabilityOverride(
	settings: BroSettings,
	capability: Capability,
	override: ModelEffortPair | undefined,
): BroSettings {
	const nextOverrides = { ...settings.overrides };
	if (override === undefined) {
		delete nextOverrides[capability];
	} else {
		nextOverrides[capability] = override;
	}
	return { ...settings, overrides: nextOverrides };
}

export function resolveModelEffort(
	pair: ModelEffortPair,
	families: AgyModelFamily[],
): { pair: ModelEffortPair; family?: AgyModelFamily } {
	// Claude/Codex/Pi selections never resolve through the Agy catalog; they pass through untouched.
	if (pair.backend && pair.backend !== "agy") return { pair };
	const family = families.find((item) => item.id === pair.model || item.variants.some((variant) => variant.id === pair.model));
	if (!family) return { pair };
	const variant = family.variants.find((item) => item.id === pair.model);
	const resolved: ModelEffortPair = {
		model: family.id,
		effort: pair.effort === "default" && variant?.effort ? variant.effort : pair.effort,
	};
	if (pair.backend !== undefined) resolved.backend = pair.backend;
	return { family, pair: resolved };
}

// A capability's effective backend: an explicit override is a complete selection, so a
// backend-less override still means Agy (all legacy stays Agy) and never inherits the
// shared default's backend. Only a capability without an override inherits the default.
export function capabilityBackend(settings: BroSettings, capability: Capability): BackendName {
	const override = settings.overrides[capability];
	if (override) return override.backend ?? "agy";
	return settings.backend ?? "agy";
}

// Routes one capability's whole pair to its backend execution selection. Agy keeps the
// existing model/effort split; Claude/Codex/Pi carry the model plus an optional effort
// ("default" means the CLI's own default and is omitted). Throws for an effort the
// resolved backend does not support instead of silently sending a mismatched pair.
export function selectionForCapability(settings: BroSettings, capability: Capability): BackendSelection {
	const pair = capabilityPair(settings, capability);
	const backend = capabilityBackend(settings, capability);
	if (isExternalBackend(backend)) {
		const meta = EXTERNAL_BACKENDS[backend];
		if (!meta.isEffort(pair.effort)) {
			throw new Error(`\`${pair.effort}\` is not supported on the ${meta.label} backend. Run \`/bro config\` to fix this.`);
		}
		return (
			pair.effort === "default"
				? { backend, model: pair.model }
				: { backend, model: pair.model, effort: pair.effort }
		) as BackendSelection;
	}
	if (!isAgyEffort(pair.effort)) {
		throw new Error(`\`${pair.effort}\` is not supported on the Agy backend. Run \`/bro config\` to fix this.`);
	}
	return agySelection({ model: pair.model, effort: pair.effort });
}

// The modal label for the exact selection a request runs with: model plus effort, where an
// omitted effort (the model's own default) reads simply "default".
export function selectionLabel(selection: BackendSelection): string {
	return `${selection.model} · ${selection.effort ?? "default"}`;
}

export function resolveCapabilitySettings(
	settings: BroSettings,
	capability: Capability,
	families: AgyModelFamily[],
): { pair: ModelEffortPair; family?: AgyModelFamily } {
	return resolveModelEffort(capabilityPair(settings, capability), families);
}

export function preferredEffort(family: AgyModelFamily): BroEffort {
	return family.efforts.includes("low") ? "low" : (family.efforts[0] ?? "default");
}

export function effortDisplay(resolved: { pair: ModelEffortPair; family?: AgyModelFamily }, backend: BackendName): string {
	if (backend in EXTERNAL_BACKENDS) {
		const meta = EXTERNAL_BACKENDS[backend as ExternalBackend];
		return meta.isEffort(resolved.pair.effort) ? resolved.pair.effort : `${resolved.pair.effort} (unsupported)`;
	}
	if (!resolved.family) return isAgyEffort(resolved.pair.effort) ? resolved.pair.effort : `${resolved.pair.effort} (unsupported)`;
	const fixed = !resolved.family.efforts.length;
	const valid = fixed ? resolved.pair.effort === "default" : resolved.family.efforts.includes(resolved.pair.effort as AgyEffort);
	if (!valid) return `${resolved.pair.effort} (unsupported)`;
	return fixed ? "fixed" : resolved.pair.effort;
}

export function settingsFile(): string {
	return join(getAgentDir(), "bro-settings.json");
}

export async function ensureSettingsFile(): Promise<void> {
	await mkdir(getAgentDir(), { recursive: true });
	try {
		const envModel = process.env.PI_BRO_MODEL?.trim();
		const host = getPiHostContext();
		const active = host?.model;
		// PiG can report a placeholder when no model is configured; only bootstrap from a catalog model.
		const pair: ModelEffortPair = envModel
			? { model: envModel, effort: "default" }
			: active && piPhysicalModel(host?.modelRegistry, active.provider, active.id)
				? { backend: "pi", model: piModelValue(active.provider, active.id), effort: "default" }
				: { model: "gemini-3.7-flash", effort: "low" };
		const initial: BroSettings = {
			...pair,
			mode: DEFAULT_BRO_MODE,
			showTurns: DEFAULT_SHOW_TURNS,
			overrides: {},
		};
		await writeFile(
			settingsFile(),
			`${JSON.stringify(settingsPayload(initial), null, 2)}\n`,
			{ encoding: "utf8", flag: "wx", mode: 0o600 },
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
}

export async function readSettings(): Promise<BroSettings> {
	await ensureSettingsFile();
	try {
		return parseBroSettings(JSON.parse(await readFile(settingsFile(), "utf8")));
	} catch (error) {
		if (error instanceof SyntaxError) throw new Error(`${settingsFile()} is not valid JSON.`);
		if (error instanceof Error) throw new Error(`${settingsFile()}: ${error.message}`);
		throw error;
	}
}

const RETIRED_BACKENDS = new Set(["grok", "muse"]);

/**
 * In-memory recovery for `/bro config` only when `bro-settings.json` still names
 * a retired backend (`grok` or `muse`). Never rewrites disk and never relaxes
 * `readSettings()` for execution.
 */
export function recoverRetiredBackendSettings(value: unknown): { settings: BroSettings; retired: string[] } | undefined {
	if (!isRecord(value) || (value.version !== undefined && value.version !== 2)) return undefined;
	const retired = new Set<string>();
	const clone: Record<string, unknown> = { ...value };
	const fallbackDefault = () => {
		const host = getPiHostContext();
		const active = host?.model;
		return active && piPhysicalModel(host?.modelRegistry, active.provider, active.id)
			? { backend: "pi", model: piModelValue(active.provider, active.id), effort: "default" }
			: { backend: "agy", model: "gemini-3.7-flash", effort: "low" };
	};
	if (isRecord(value.default) && typeof value.default.backend === "string" && RETIRED_BACKENDS.has(value.default.backend)) {
		retired.add(value.default.backend);
		clone.default = fallbackDefault();
	} else if (value.default === undefined && typeof value.backend === "string" && RETIRED_BACKENDS.has(value.backend)) {
		retired.add(value.backend);
		Object.assign(clone, fallbackDefault());
	}
	if (isRecord(value.overrides)) {
		const nextOverrides: Record<string, unknown> = {};
		for (const [cap, pair] of Object.entries(value.overrides)) {
			if (isRecord(pair) && typeof pair.backend === "string" && RETIRED_BACKENDS.has(pair.backend)) {
				retired.add(pair.backend);
				continue;
			}
			nextOverrides[cap] = pair;
		}
		clone.overrides = nextOverrides;
	}
	if (!retired.size) return undefined;
	return { settings: parseBroSettings(clone), retired: [...retired] };
}

export async function readSettingsForConfig(): Promise<{ settings: BroSettings; notice?: string }> {
	try {
		return { settings: await readSettings() };
	} catch (error) {
		try {
			const raw = JSON.parse(await readFile(settingsFile(), "utf8")) as unknown;
			const recovered = recoverRetiredBackendSettings(raw);
			if (recovered) {
				const names = recovered.retired.join(" and ");
				return {
					settings: recovered.settings,
					notice: `Removed retired backend (${names}) from config view — pick a replacement and save.`,
				};
			}
		} catch { /* Fall through to the original settings error. */ }
		throw error;
	}
}

// Exported so persistence stays testable without touching the filesystem. This only ever omits
// the `overrides` key itself when there are no overrides at all — it does NOT deduplicate or drop
// any individual override that happens to match the shared default; see withCapabilityOverride
// for why an explicit override is always kept until the user clears it back to "Default".
export function settingsPayload(settings: BroSettings): Record<string, unknown> {
	const overrides: Record<string, unknown> = {};
	for (const [capability, pair] of Object.entries(settings.overrides)) {
		if (pair) overrides[capability] = { backend: pair.backend ?? "agy", model: pair.model, effort: pair.effort };
	}
	return {
		version: 2,
		default: { backend: settings.backend ?? "agy", model: settings.model, effort: settings.effort },
		mode: settings.mode,
		showTurns: settings.showTurns,
		...(Object.keys(overrides).length ? { overrides } : {}),
	};
}

export async function writeSettings(settings: BroSettings): Promise<void> {
	// ponytail: last writer wins across concurrent Pi processes; add locking only if that becomes a common workflow.
	await mkdir(getAgentDir(), { recursive: true });
	const file = settingsFile();
	let target = file;
	let exists = false;
	try {
		await lstat(file);
		exists = true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (exists) {
		target = await realpath(file);
	}
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(settingsPayload(settings), null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
			flush: true,
		});
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

export function preferencesFile(): string {
	return join(getAgentDir(), "bro-preferences.md");
}
export const PREFERENCES_FILE = preferencesFile();
// Larger files are rejected before reading, even by the editor; the prompt limit is MAX_PREFERENCES_CHARS.
export const MAX_PREFERENCES_FILE_BYTES = 64 * 1024;

// Raw file text for the editor, undefined when there is no file: never rejects for length, so an
// oversize file can be opened and trimmed.
export async function readPreferencesRaw(): Promise<string | undefined> {
	const file = preferencesFile();
	let size: number;
	try {
		size = (await stat(file)).size;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`Cannot read ${file}: ${errorMessage(error)}`);
	}
	if (size > MAX_PREFERENCES_FILE_BYTES) throw new Error(`${file} is larger than 64 KB. Edit or delete it directly.`);
	try {
		return (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
	} catch (error) {
		throw new Error(`Cannot read ${file}: ${errorMessage(error)}`);
	}
}

// Preferences for prompts: "" when absent or blank. Re-read on every request. An oversize file stops
// the request before any backend call instead of being silently truncated.
export async function readPreferences(): Promise<string> {
	const file = preferencesFile();
	const text = ((await readPreferencesRaw()) ?? "").trim();
	if (text.length > MAX_PREFERENCES_CHARS) {
		throw new Error(`${file} is ${text.length.toLocaleString("en-US")} characters; keep it under ${MAX_PREFERENCES_CHARS.toLocaleString("en-US")} (it's sent with every request). Use /bro preferences to trim it.`);
	}
	return text;
}

// Saves and deletes run one at a time, even across a closed and reopened editor, so a slow delete
// from an earlier editor can never remove a file saved by a later one.
let preferencesWrites: Promise<void> = Promise.resolve();
export function queuePreferencesWrite(write: () => Promise<void>): Promise<void> {
	const next = preferencesWrites.then(write);
	preferencesWrites = next.catch(() => {});
	return next;
}

