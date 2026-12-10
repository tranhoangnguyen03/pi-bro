import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ModelRuntime,
	SettingsManager as PiSettingsManager,
	getAgentDir as piGetAgentDir,
	resolveModelScopeWithDiagnostics as piResolveModelScopeWithDiagnostics,
} from "@earendil-works/pi-coding-agent";
import {
	ADVISOR_COMPATIBILITY,
	advisorSteeringFile,
	ADVISOR_TOOL_NAME,
	advisorAgyCompatible,
	readAdvisorSteering,
	resolveAdvisorState,
} from "./advisor-core.ts";
import { agyFailureMessage, piEffectiveEffort, reviewBackendNotice, splitPiModel, verifyCliSubscription } from "./backend.ts";
import { resolveCliChildAuth } from "./cli-auth.ts";
import { createConfigModal } from "./config-ui.ts";
import { createConfigNavigationModal, type ConfigNavigationOptions } from "./config-navigation-ui.ts";
import { type ConfigNavAction, type ConfigNavState } from "./config-navigation.ts";
import { showBroModal, showPreferencesModal, showAdvisorSteerModal } from "./explain-modal.ts";
import { openBroOverlay } from "./modal-kit.ts";
import { readAutomaticChecks, writeAutomaticChecks } from "./overthink-state.ts";
import {
	type AgyEffort,
	type AgyModelFamily,
	type BackendName,
	type BroSettings,
	type CodexModelChoice,
	type PiModelChoice,
	AGY_EFFORTS,
	CAPABILITIES,
	CAPABILITY_LABELS,
	EFFORTS,
	EXTERNAL_BACKENDS,
	isExternalBackend,
	capabilityBackend,
	capabilityOverride,
	capabilityPair,
	readPreferences,
	readSettings,
	readSettingsForConfig,
	resolveCapabilitySettings,
	resolveModelEffort,
	toPiModelChoices,
	writeSettings,
} from "./settings.ts";
import { hasBroCustomUi } from "./ui-capabilities.ts";
import { errorMessage, isRecord, withDoctor } from "./util.ts";

export function formatAgyUsage(value: unknown): string {
	if (!isRecord(value) || value.status !== "SUCCESS" || typeof value.response !== "string") {
		throw new Error("Agy returned invalid usage data.");
	}

	const groups = new Map<string, string[]>();
	for (const line of value.response.trim().split("\n")) {
		const [group, limit, remaining, resetTime] = line.split("\t");
		if (!group || !limit || !remaining) throw new Error("Agy returned invalid usage data.");
		const reset = resetTime ? new Date(resetTime) : undefined;
		const resetText = reset && !Number.isNaN(reset.getTime()) ? ` — resets ${reset.toLocaleString()}` : "";
		const items = groups.get(group) ?? [];
		items.push(`- **${limit}:** ${remaining}${resetText}`);
		groups.set(group, items);
	}
	if (!groups.size) throw new Error("Agy returned no usage information.");

	const sections = [...groups].map(([group, items]) => `## ${group}\n\n${items.join("\n")}`);
	return `# Agy usage\n\n${sections.join("\n\n")}`;
}

export function parseAgyModels(output: string): AgyModelFamily[] {
	// ponytail: Agy exposes a tab-separated variant list; group dynamically by effort suffix without hard-coding model names.
	const families = new Map<string, AgyModelFamily>();
	for (const line of output.split(/\r?\n/)) {
		const [rawId, ...rawLabel] = line.split("\t");
		if (!rawId?.trim() || !rawLabel.length) continue;
		const id = rawId.trim();
		const label = rawLabel.join(" ").trim();
		const effortMatch = /\s+\((Low|Medium|High|XHigh|Max)\)$/i.exec(label);
		const matchedEffort = effortMatch?.[1]?.toLowerCase() as AgyEffort | undefined;
		const effort = matchedEffort && AGY_EFFORTS.includes(matchedEffort) && id.endsWith(`-${matchedEffort}`)
			? matchedEffort
			: undefined;
		const familyId = effort ? id.slice(0, -effort.length - 1) : id;
		const family = families.get(familyId) ?? {
			id: familyId,
			label: effort ? label.replace(/\s+\((Low|Medium|High|XHigh|Max)\)$/i, "") : label,
			efforts: [],
			variants: [],
		};
		if (effort && !family.efforts.includes(effort)) family.efforts.push(effort);
		family.variants.push({ id, effort });
		families.set(familyId, family);
	}
	if (!families.size) throw new Error("Agy returned no available models.");
	for (const family of families.values()) {
		family.efforts.sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b));
	}
	return [...families.values()];
}

export async function listAgyModels(
	pi: ExtensionAPI,
	signal?: AbortSignal,
	doctorCommand = "/bro doctor",
): Promise<AgyModelFamily[]> {
	const result = await probeCli(pi, "agy", ["models"], signal, 30_000);
	if (result.killed || result.code !== 0) throw new Error(agyFailureMessage("list models", result, doctorCommand));
	try {
		return parseAgyModels(result.stdout);
	} catch (error) {
		throw new Error(withDoctor(error, doctorCommand));
	}
}

export function parseCodexModelsCache(raw: string): CodexModelChoice[] {
	const data = JSON.parse(raw) as unknown;
	if (!data || typeof data !== "object" || !Array.isArray((data as { models?: unknown }).models)) {
		throw new Error("Unexpected Codex models_cache.json format.");
	}
	const seen = new Set<string>();
	const models: CodexModelChoice[] = [];
	for (const item of (data as { models: unknown[] }).models) {
		if (!item || typeof item !== "object") continue;
		const record = item as { slug?: unknown; display_name?: unknown; visibility?: unknown };
		if (record.visibility === "hide") continue;
		if (typeof record.slug !== "string" || !record.slug.trim()) continue;
		const value = record.slug.trim();
		if (seen.has(value)) continue;
		seen.add(value);
		const label = typeof record.display_name === "string" && record.display_name.trim()
			? record.display_name.trim()
			: value;
		models.push({ value, label });
	}
	return models;
}

/** Reads Codex's local models_cache.json (respecting CODEX_HOME). Returns [] when absent so custom model IDs still work. */
export async function listCodexModels(codexHome?: string): Promise<CodexModelChoice[]> {
	const base = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
	const file = join(base, "models_cache.json");
	let raw: string;
	try {
		raw = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return parseCodexModelsCache(raw);
}

type PiDoctorRuntime = {
	getAgentDir: typeof piGetAgentDir;
	resolveModelScopeWithDiagnostics: typeof piResolveModelScopeWithDiagnostics;
	SettingsManager: typeof PiSettingsManager;
};

let piDoctorRuntime: PiDoctorRuntime | undefined;

/** Register Pi SDK helpers from the Pi entrypoint so listPiModels never relies on speculative runtime imports. */
export function configurePiDoctorRuntime(runtime: PiDoctorRuntime): void {
	piDoctorRuntime = runtime;
}

// The Pi backend's selectable models: the configured scoped models (enabledModels) when present,
// else every model with configured auth. Physical models only -- a virtual model routes elsewhere
// and cannot be driven as a standalone in-process session. This never makes a model request.
export async function listPiModels(
	ctx: ExtensionCommandContext,
	signal?: AbortSignal,
): Promise<{ models: PiModelChoice[]; scope: "scoped" | "available"; diagnostics: string[]; modelRuntime: ModelRuntime }> {
	if (!ctx.modelRegistry) {
		throw new Error("Pi host model registry is unavailable outside a live Pi session.");
	}
	let runtime = piDoctorRuntime;
	if (!runtime) {
		const piPkg = "@earendil-works/" + "pi-coding-agent";
		runtime = (await import(piPkg)) as PiDoctorRuntime;
	}
	const { getAgentDir, resolveModelScopeWithDiagnostics, SettingsManager } = runtime;
	const { bridgePiRuntimeForCatalog } = await import("./backend.ts");
	let projectTrusted = true;
	try { projectTrusted = ctx.isProjectTrusted?.() ?? true; } catch { projectTrusted = false; }
	const settingsManager = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted });
	// Share the executor's bridge: without the host's runtime credentials this catalog would hide
	// models that a run can actually use, so `/bro config` and `/bro doctor` would disagree with it.
	const modelRuntime = await bridgePiRuntimeForCatalog(ctx, getAgentDir());
	if (signal?.aborted) throw new Error("Canceled.");

	const patterns = settingsManager.getEnabledModels() ?? [];
	const hostScoped = ctx.scopedModels;
	// The host has already resolved --models / enabledModels. A nonempty host
	// scope wins even if the on-disk patterns disagree or do not exist.
	if (hostScoped?.length) {
		const effective = hostScoped.flatMap(({ model, thinkingLevel }) => {
			const selected = ctx.modelRegistry.find(model.provider, model.id);
			return selected && ctx.modelRegistry.hasConfiguredAuth(selected)
				? [{ model: selected, thinkingLevel }] : [];
		});
		return {
			models: toPiModelChoices(effective),
			scope: "scoped",
			diagnostics: effective.length < hostScoped.length
				? ["A model in the active host scope is no longer available or authenticated. Refresh the host selection."] : [],
			modelRuntime,
		};
	}
	if (patterns.length) {
		if (hostScoped !== undefined) {
			// The host explicitly reports an empty resolved scope. Never turn it
			// into an unscoped picker, or recompute options from newer disk files.
			return {
				models: [], scope: "scoped",
				diagnostics: ["The active host has no scoped models. Check its --models / enabledModels selection; reload the host after editing settings."],
				modelRuntime,
			};
		}
		// Old test hosts without scopedModels can still resolve file patterns;
		// use only the host-backed catalog for both choices and diagnostics.
		const resolved = await resolveModelScopeWithDiagnostics(patterns, modelRuntime);
		return {
			models: toPiModelChoices(resolved.scopedModels),
			scope: "scoped",
			diagnostics: resolved.diagnostics.map((entry) => entry.message),
			modelRuntime,
		};
	}
	// SDK documents [] as "no scope" when there are no enabledModels.
	// The API cannot distinguish this from a failed CLI --models scope that
	// resolved to [], since it does not expose the CLI source patterns.
	const available = ctx.modelRegistry.getAvailable().map((model) => ({ model }));
	return { models: toPiModelChoices(available), scope: "available", diagnostics: [], modelRuntime };
}

// The requested and effective Pi effort, computed rather than assumed: a model that cannot reason
// runs at "off", and a level the model does not offer is clamped by the SDK. Reporting the real
// value is what makes this line truthful instead of a blanket clamp claim.
function piEffortDetail(model: Parameters<typeof piEffectiveEffort>[0], effort: string): string {
	const effective = piEffectiveEffort(model, effort);
	if (effective === effort) return effort === "default" ? "Pi's configured default" : effort;
	return `${effort} → ${effective} (clamped)`;
}

// Every diagnostic CLI probe runs away from the user's project and cleans up on all outcomes.
async function probeCli(
	pi: ExtensionAPI, binary: string, args: string[], signal: AbortSignal | undefined, timeout: number,
): Promise<Awaited<ReturnType<ExtensionAPI["exec"]>>> {
	const runDirectory = await mkdtemp(join(tmpdir(), "pi-bro-"));
	try {
		const result = await pi.exec(binary, args, { cwd: runDirectory, signal, timeout });
		if (signal?.aborted) throw new Error("Canceled.");
		return result;
	} finally {
		await rm(runDirectory, { recursive: true, force: true });
	}
}

async function checkAgyVersion(pi: ExtensionAPI, signal: AbortSignal, doctorCommand: string): Promise<string> {
	const result = await probeCli(pi, "agy", ["--version"], signal, 10_000);
	if (result.killed || result.code !== 0) throw new Error(agyFailureMessage("start", result, doctorCommand));
	const version = result.stdout.trim() || result.stderr.trim();
	if (!version) throw new Error(`Agy returned no version information. Update Agy, then run \`${doctorCommand}\` again.`);
	return version;
}

function resolveCatalogSettings(
	settings: BroSettings,
	families: AgyModelFamily[],
): { settings: BroSettings; family?: AgyModelFamily } {
	const resolved = resolveModelEffort({ model: settings.model, effort: settings.effort }, families);
	if (!resolved.family) return { settings };
	return { family: resolved.family, settings: { ...settings, ...resolved.pair } };
}

async function checkCliVersion(
	pi: ExtensionAPI,
	binary: string,
	displayName: string,
	signal: AbortSignal,
	doctorCommand: string,
): Promise<string> {
	const result = await probeCli(pi, binary, ["--version"], signal, 10_000);
	if (result.killed || result.code !== 0) {
		const detail = result.stderr.trim() || result.stdout.trim();
		throw new Error(
			detail
				? `${displayName} could not start: ${detail}\n\nRun \`${doctorCommand}\` for setup help.`
				: `${displayName} could not start. Make sure ${displayName} is installed and on PATH, then run \`${doctorCommand}\`.`,
		);
	}
	const version = result.stdout.trim() || result.stderr.trim();
	if (!version) throw new Error(`${displayName} returned no version information. Update ${displayName}, then run \`${doctorCommand}\` again.`);
	return version;
}

// Auth status only: a version/auth answer without a model request. A passing answer here
// says the CLI starts and reports signed-in state -- it does not imply connectivity.
async function checkClaudeAuth(pi: ExtensionAPI, signal: AbortSignal, doctorCommand: string): Promise<string> {
	const auth = resolveCliChildAuth("claude");
	if (auth.subscription) {
		const outcome = await verifyCliSubscription("claude", auth.env, signal, 5_000, 15_000, undefined, { bypassCache: true });
		if (outcome) throw new Error("message" in outcome ? outcome.message : "Unexpected subscription preflight outcome");
		return "subscription login verified (not a model request or account identity check)";
	}
	const result = await probeCli(pi, "claude", ["auth", "status"], signal, 15_000);
	if (result.killed || result.code !== 0) {
		const detail = result.stderr.trim() || result.stdout.trim();
		throw new Error(detail ? `Claude auth status: ${detail}` : `Claude auth status is unknown. Sign in, then run \`${doctorCommand}\`.`);
	}
	let status: unknown;
	try { status = JSON.parse(result.stdout); } catch { throw new Error(`Claude returned unreadable auth status; sign in and retry \`${doctorCommand}\`.`); }
	if (!isRecord(status) || status.loggedIn !== true) throw new Error("Claude is not signed in. Run `claude auth login`.");
	return "authentication configured (not a connectivity test)";
}

// Auth status only: a version/auth answer without a model request. A passing answer here
// says the CLI starts and reports signed-in state -- it does not imply connectivity.
async function checkCodexAuth(pi: ExtensionAPI, signal: AbortSignal, cwd: string): Promise<string> {
	const auth = resolveCliChildAuth("codex");
	if (auth.subscription) {
		const outcome = await verifyCliSubscription("codex", auth.env, signal, 5_000, 15_000, cwd, { bypassCache: true });
		if (outcome) throw new Error("message" in outcome ? outcome.message : "Unexpected subscription preflight outcome");
		return "ChatGPT login and built-in OpenAI provider route verified (not a model request or billing proof)";
	}
	const result = await probeCli(pi, "codex", ["login", "status"], signal, 15_000);
	if (result.killed || result.code !== 0) {
		const detail = result.stderr.trim() || result.stdout.trim();
		throw new Error(detail ? `Codex auth status: ${detail}` : "Codex is not logged in. Run `codex login`.");
	}
	const status = result.stdout.trim() || result.stderr.trim();
	if (!status || !/logged in/i.test(status)) throw new Error("Codex is not logged in. Run `codex login`.");
	return "authentication configured (not a connectivity test)";
}

async function checkAgyUsage(pi: ExtensionAPI, signal: AbortSignal, doctorCommand: string): Promise<string> {
	const result = await probeCli(pi, "agy", ["-p", "/usage", "--output-format", "json", "--print-timeout", "30s", "--sandbox"], signal, 35_000);
	if (result.killed || result.code !== 0) throw new Error(agyFailureMessage("check account usage", result, doctorCommand));
	try {
		return formatAgyUsage(JSON.parse(result.stdout));
	} catch (error) {
		throw new Error(withDoctor(error instanceof SyntaxError ? "Agy returned invalid usage data." : error, doctorCommand));
	}
}

export type DoctorReportOptions = {
	configCommand?: string;
	doctorCommand?: string;
	preferencesCommand?: string;
	advisorSteerCommand?: string;
	preferencesScopeLabel?: string;
	capabilities?: readonly (typeof CAPABILITIES)[number][];
	plain?: boolean;
	allowPiBackend?: boolean;
	advisorCheck?: () => Promise<{ ok: boolean; detail: string }> | { ok: boolean; detail: string };
	extraChecks?: () => Promise<Array<{ name: string; ok: boolean; detail: string }>>;
};

export async function doctorReport(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	signal: AbortSignal,
	options: DoctorReportOptions = {},
): Promise<string> {
	const configCommand = options.configCommand ?? "/bro config";
	const doctorCommand = options.doctorCommand ?? "/bro doctor";
	const preferencesCommand = options.preferencesCommand ?? "/bro preferences";
	const advisorSteerCommand = options.advisorSteerCommand ?? "/bro advisor-steer";
	const preferencesScopeLabel = options.preferencesScopeLabel ?? "Simplify, BTW, Elevate, Grill Me, Guided Review, and Overthink";
	const checkedCapabilities = options.capabilities ?? CAPABILITIES;
	const allowPiBackend = options.allowPiBackend ?? true;
	const lines: string[] = [];
	let failed = false;
	let settings: BroSettings | undefined;
	let models: AgyModelFamily[] | undefined;
	let agyVersion: string | undefined;
	const findPiModel = (provider: string, id: string) => {
		const model = ctx.modelRegistry?.find(provider, id);
		return model?.api === "pi-virtual" ? undefined : model;
	};
	const hasPiAuth = (model: NonNullable<ReturnType<typeof findPiModel>>) =>
		Boolean(ctx.modelRegistry?.hasConfiguredAuth(model));
	const pass = (name: string, detail: string) => lines.push(`- ✓ **${name}:** ${detail}`);
	const fail = (name: string, error: unknown) => {
		failed = true;
		lines.push(`- ✗ **${name}:** ${errorMessage(error)}`);
	};

	if (options.extraChecks) {
		for (const check of await options.extraChecks()) {
			if (check.ok) pass(check.name, check.detail);
			else fail(check.name, check.detail);
		}
	}

	try {
		settings = await readSettings();
		pass("Settings", `valid · mode: ${settings.mode}`);
	} catch (error) {
		fail("Settings", error);
	}

	try {
		const preferences = await readPreferences();
		pass("Preferences", preferences ? `${preferences.length.toLocaleString("en-US")} characters · used by ${preferencesScopeLabel} (not Advisor)` : `none — ${preferencesCommand} to add some`);
	} catch (error) {
		fail("Preferences", error);
	}

	// Probe only the backends some feature actually selects: a Claude/Codex-only setup never
	// requires Agy to be installed, and vice versa.
	const backendInUse = (backend: BackendName) => settings
		? checkedCapabilities.some(capability => capabilityBackend(settings, capability) === backend)
		: backend === "agy";
	const agyInUse = backendInUse("agy");
	const piInUse = backendInUse("pi");

	let agyStarted = false;
	if (agyInUse) {
		try {
			agyVersion = await checkAgyVersion(pi, signal, doctorCommand);
			pass("Agy", agyVersion);
			agyStarted = true;
		} catch (error) {
			if (signal.aborted) throw error;
			fail("Agy", error);
		}

		if (agyStarted) {
			try {
				models = await listAgyModels(pi, signal, doctorCommand);
				pass("Model catalog", `${models.length} model${models.length === 1 ? "" : "s"} available`);
			} catch (error) {
				if (signal.aborted) throw error;
				fail("Model catalog", error);
			}

			try {
				await checkAgyUsage(pi, signal, doctorCommand);
				pass("Account", "connected");
			} catch (error) {
				if (signal.aborted) throw error;
				fail("Account", error);
			}
		}
	} else {
		pass("Agy", "not probed — no feature selects the Agy backend");
	}

	// Claude and Codex share a version probe and each has a supported auth probe.
	for (const backend of ["claude", "codex"] as const) {
		const label = EXTERNAL_BACKENDS[backend].label;
		if (!backendInUse(backend)) {
			pass(label, `not probed — no feature selects the ${label} backend`);
			continue;
		}
		try {
			pass(label, await checkCliVersion(pi, backend, label, signal, doctorCommand));
		} catch (error) {
			if (signal.aborted) throw error;
			fail(label, error);
		}
		try {
			pass(`${label} auth`, await (backend === "claude" ? checkClaudeAuth(pi, signal, doctorCommand) : checkCodexAuth(pi, signal, ctx.cwd)));
		} catch (error) {
			if (signal.aborted) throw error;
			fail(`${label} auth`, error);
		}
		if (backend === "codex") {
			try {
				const codexModels = await listCodexModels();
				pass(
					"Codex model catalog",
					codexModels.length
						? `${codexModels.length} model${codexModels.length === 1 ? "" : "s"} cached in models_cache.json`
						: "none cached — custom model IDs still work",
				);
			} catch (error) {
				fail("Codex model catalog", error);
			}
		}
	}

	// Pi is in-process: validate the host-selected physical model without a
	// CLI spawn or a live model turn. A passing answer means the model resolves and has configured
	// auth; it is not a connectivity test.
	if (piInUse) {
		if (!allowPiBackend || !ctx.modelRegistry) {
			fail("Pi model catalog", `Pi backend is unavailable outside a live Pi session. Run \`${configCommand}\` to choose Agy, Claude, or Codex.`);
		} else {
			try {
				const { models: piModels, scope, diagnostics } = await listPiModels(ctx, signal);
				pass("Pi model catalog", `${piModels.length} physical model${piModels.length === 1 ? "" : "s"} selectable · ${scope === "scoped" ? "from enabledModels (scoped)" : "all models with configured auth"}`);
				for (const diagnostic of diagnostics) lines.push(`- ℹ **Pi scoped models:** ${diagnostic}`);
			} catch (error) {
				if (signal.aborted) throw error;
				fail("Pi model catalog", error);
			}
		}
	} else if (allowPiBackend) {
		pass("Pi", "not probed — no feature selects the Pi backend");
	}

	if (settings) {
		const defaultBackend = settings.backend ?? "agy";
		if (isExternalBackend(defaultBackend) && defaultBackend !== "pi") {
			// readSettings already validates each external pair against this backend's effort range.
			pass("Selected model", `${defaultBackend} \`${settings.model}\``);
			pass("Reasoning effort", settings.effort === "default" ? "built into the selected model" : settings.effort);
		} else if (defaultBackend === "pi") {
			if (!allowPiBackend || !ctx.modelRegistry) {
				fail("Selected model", `pi \`${settings.model}\` requires a live Pi session. Run \`${configCommand}\` to choose Agy, Claude, or Codex.`);
			} else {
				const parts = splitPiModel(settings.model);
				const physical = parts ? findPiModel(parts.providerId, parts.modelId) : undefined;
				if (!parts) {
					fail("Selected model", `\`${settings.model}\` is not a \`<provider>/<id>\` Pi model. Run \`${configCommand}\` to choose another.`);
				} else if (!physical) {
					fail("Selected model", `pi \`${settings.model}\` is unavailable or virtual. Run \`${configCommand}\` to choose another.`);
				} else {
					if (!hasPiAuth(physical)) {
						fail("Selected model", `pi \`${settings.model}\` has no configured auth. Sign in with Pi's /login, then run \`${doctorCommand}\`.`);
					} else {
						pass("Selected model", `pi \`${settings.model}\``);
					}
				}
				pass("Reasoning effort", piEffortDetail(physical, settings.effort));
			}
		} else if (models) {
			const current = resolveCatalogSettings(settings, models);
			if (!current.family) {
				pass("Selected model", `agy \`${settings.model}\` (custom — not in \`agy models\` catalog)`);
				pass("Reasoning effort", settings.effort === "default" ? "built into the selected model" : settings.effort);
			} else {
				pass("Selected model", `agy \`${current.family.id}\``);
				const effort = current.settings.effort;
				if (!current.family.efforts.length && effort === "default") {
					pass("Reasoning effort", "built into the selected model");
				} else if (effort !== "default" && current.family.efforts.includes(effort as AgyEffort)) {
					pass("Reasoning effort", effort);
				} else {
					fail("Reasoning effort", `\`${effort}\` is unsupported. Run \`${configCommand}\` to choose another.`);
				}
			}
		}

		for (const capability of checkedCapabilities) {
			const label = CAPABILITY_LABELS[capability];
			const override = capabilityOverride(settings, capability);
			const backend = capabilityBackend(settings, capability);
			const pair = capabilityPair(settings, capability);
			// Review on a shell-capable sandbox is informational, never a failure: report the capability
			// normally, then append one advisory line. Every branch below goes through here.
			const reviewNotice = capability === "review" ? reviewBackendNotice(backend) : undefined;
			const passCapability = (detail: string) => {
				pass(label, detail);
				if (reviewNotice) lines.push(`- ℹ **${label}:** ${reviewNotice}`);
			};
			if (isExternalBackend(backend) && backend !== "pi") {
				const selection = `${override ? "override " : ""}${backend} \`${pair.model}\`${pair.effort === "default" ? "" : ` (${pair.effort})`}`;
				passCapability(override ? selection : `${selection} · using the shared default`);
				continue;
			}
			if (backend === "pi") {
				if (!allowPiBackend || !ctx.modelRegistry) {
					fail(label, `\`${pair.model}\` uses Pi backend, unavailable outside Pi. Run \`${configCommand}\` to choose another.`);
					continue;
				}
				const parts = splitPiModel(pair.model);
				if (!parts) {
					fail(label, `\`${pair.model}\` is not a \`<provider>/<id>\` Pi model. Run \`${configCommand}\` to fix this.`);
					continue;
				}
				const physical = findPiModel(parts.providerId, parts.modelId);
				if (!physical) {
					fail(label, `\`${pair.model}\` is unavailable or virtual. Run \`${configCommand}\` to choose a physical model.`);
					continue;
				}
				if (!hasPiAuth(physical)) {
					fail(label, `\`${pair.model}\` resolves but has no configured auth. Sign in with Pi's /login, then run \`${doctorCommand}\`.`);
					continue;
				}
				// Scope membership is reported separately from catalog membership: a model can be usable
				// without being in enabledModels, and the picker would not offer it as a scoped choice.
				const scoped = (ctx.scopedModels ?? []).some((entry) => entry.model.provider === parts.providerId && entry.model.id === parts.modelId);
				const tools =
					capability === "advisor"
						? "read/bash/edit/write in the workspace, no nested delegation or MCP"
						: capability === "btw"
							? "none in conversation-only; read/bash/edit/write in the workspace in full permission"
							: capability === "review"
								? "read/grep/find/ls in the captured checkout, no shell"
								: "no tools";
						passCapability(
							`${override ? "override " : ""}pi \`${pair.model}\` · effort ${piEffortDetail(physical, pair.effort)} · ${scoped ? "in your scoped models" : "not in your scoped models"} · tools: ${tools}`,
						);
				continue;
			}
			// No Agy catalog available: the Agy branch above is the only one that gets here, so there is
			// nothing to validate, but a shell-capable review override still deserves its advisory.
			if (!models) {
				if (reviewNotice) lines.push(`- ℹ **${label}:** ${reviewNotice}`);
				continue;
			}
			const resolved = resolveCapabilitySettings(settings, capability, models);
			if (!resolved.family) {
				passCapability(
					override
						? `override agy \`${resolved.pair.model}\`${resolved.pair.effort === "default" ? "" : ` (${resolved.pair.effort})`} · custom — not in \`agy models\` catalog`
						: "using the shared default",
				);
				continue;
			}
			const effortOk = !resolved.family.efforts.length
				? resolved.pair.effort === "default"
				: resolved.pair.effort !== "default" && resolved.family.efforts.includes(resolved.pair.effort as AgyEffort);
			if (!effortOk) {
				fail(label, `\`${resolved.pair.effort}\` is unsupported for \`${resolved.family.id}\`. Run \`${configCommand}\` to fix this.`);
				continue;
			}
			passCapability(
				override
					? `override agy \`${resolved.family.id}\`${resolved.pair.effort === "default" ? "" : ` (${resolved.pair.effort})`}`
					: "using the shared default",
			);
		}
	}

	// bro_advisor has no on/off preference to compare against -- it is only ever gated by this
	// host's own tool restrictions, which this reads via pi.getAllTools()/pi.getActiveTools() and
	// never overrides. Exposed-but-inactive is the one genuine anomaly worth failing on.
	if (options.advisorCheck) {
		const res = await options.advisorCheck();
		if (res.ok) pass("Advisor tool", res.detail);
		else fail("Advisor tool", res.detail);
	} else {
		const advisorExposed = pi.getAllTools().some((tool) => tool.name === ADVISOR_TOOL_NAME);
		const advisorActive = pi.getActiveTools().includes(ADVISOR_TOOL_NAME);
		if (advisorExposed && !advisorActive) fail("Advisor tool", "bro_advisor is exposed but not active in this session. Run /reload.");
		else pass("Advisor tool", advisorExposed ? "bro_advisor is exposed and active" : "bro_advisor is not exposed by this host (tool restriction, or the extension has not finished loading)");
	}
	const sessionSteering = resolveAdvisorState(ctx.sessionManager.getBranch()).steering.trim();
	pass("Advisor steering (session)", sessionSteering ? `${sessionSteering.length.toLocaleString("en-US")} characters · ${advisorSteerCommand}` : `none — ${advisorSteerCommand} to set for this session`);
	try {
		const durable = await readAdvisorSteering();
		const steeringPath = advisorSteeringFile();
		pass("Advisor steering (durable)", durable ? `${durable.length.toLocaleString("en-US")} characters · ${steeringPath}` : `none — ${steeringPath}`);
	} catch (error) {
		fail("Advisor steering (durable)", error);
	}
	if (settings && capabilityBackend(settings, "advisor") === "claude") {
		pass("Advisor compatibility", "Claude backend — no Agy version floor applies");
	} else if (settings && capabilityBackend(settings, "advisor") === "codex") {
		pass("Advisor compatibility", "Codex backend — no Agy version floor applies");
	} else if (settings && capabilityBackend(settings, "advisor") === "pi") {
		if (allowPiBackend) {
			pass("Advisor compatibility", "Pi backend — runs in-process; no Agy version floor or CLI probe applies");
		} else {
			fail("Advisor compatibility", `Pi backend is unavailable outside a live Pi session. Run \`${configCommand}\` to choose Agy, Claude, or Codex.`);
		}
	} else if (agyVersion && advisorAgyCompatible(agyVersion)) pass("Advisor compatibility", ADVISOR_COMPATIBILITY);
	else if (agyVersion) fail("Advisor compatibility", `installed \`${agyVersion}\`; requires Agy >=1.1.15. Run \`agy update\`.`);

	return `# Bro doctor\n\n${lines.join("\n")}\n\n**${failed ? "Bro needs attention." : "Bro is ready."}**\n\n${
		failed
			? options.plain
				? `Fix the failed items, then run \`${doctorCommand} --plain\` to check again.`
				: "Fix the failed items, then press **R** to check again."
			: "No assistant response was sent and no model turn was run. Version/auth checks do not imply connectivity."
	}`;
}

export type BroConfigModalOptions = {
	allowPiBackend?: boolean;
	navigation?: ConfigNavigationOptions;
	doctorOptions?: DoctorReportOptions;
};

/** Global/Features navigation over the existing settings modal and editor contracts. */
export async function showBroConfigModal(
	ctx: ExtensionCommandContext,
	pi: ExtensionAPI,
	options: BroConfigModalOptions = {},
): Promise<void> {
	if (!hasBroCustomUi(ctx)) {
		ctx.ui.notify("Use /bro config in Pi's interactive UI.", "warning");
		return;
	}
	const allowPiBackend = options.allowPiBackend ?? true;
	const navigation: ConfigNavState = {screen:"root"};
	for (;;) {
		// Even invalid settings must not prevent access to Doctor. The placeholder is navigation-only:
		// every editable page re-reads the actual settings and refuses to edit on failure.
		let current: BroSettings;
		try { current = (await readSettingsForConfig()).settings; }
		catch (error) {
			ctx.ui.notify("Settings unavailable: "+errorMessage(error)+". Global > Doctor can diagnose.", "warning");
			current = { backend:"agy",model:"(unavailable)",effort:"default",mode:"balanced",showTurns:1,overrides:{} };
		}
		let automatic = true;
		try { automatic = await readAutomaticChecks(); }
		catch (error) { ctx.ui.notify("Overthink automatic setting: " + errorMessage(error), "warning"); }
		const selected = await openBroOverlay<ConfigNavAction>(
			ctx, createConfigNavigationModal(navigation, current, automatic, options.navigation), {mouse:true}
		);
		if (!selected || selected.kind === "close") return;
		if (selected.kind === "preferences") {
			await showPreferencesModal(ctx);
			continue;
		}
		if (selected.kind === "advisor-steer") {
			await showAdvisorSteerModal(ctx,pi);
			continue;
		}
		if (selected.kind === "overthink-toggle") {
			try {
				const next = !(await readAutomaticChecks());
				await writeAutomaticChecks(next);
				ctx.ui.notify("Overthink automatic checks: " + (next ? "On" : "Off"), "info");
			} catch (error) { ctx.ui.notify("Overthink automatic checks: " + errorMessage(error), "error"); }
			continue;
		}
		if (selected.kind === "doctor") {
			await showBroModal(ctx,{
				loadingText:"Checking Bro setup…",
				retryable:true,
				retryLabel:"check again",
				run:async(signal)=>({text:await doctorReport(pi, ctx, signal, options.doctorOptions)}),
			});
			continue;
		}
		if (selected.kind !== "settings") continue;
		// Catalog discovery is needed only when an editable settings page is opened, not on
		// every navigation or diagnostic visit. Keep independent Agy/Pi failure handling.
		let settings:BroSettings;
		try {
			const loaded = await readSettingsForConfig();
			settings = loaded.settings;
			if (loaded.notice) ctx.ui.notify(loaded.notice, "warning");
		}
		catch (error) { ctx.ui.notify(withDoctor(error, options.doctorOptions?.doctorCommand),"error"); continue; }
		let families:AgyModelFamily[]=[];
		try { families=await listAgyModels(pi, undefined, options.doctorOptions?.doctorCommand); }
		catch { ctx.ui.notify("Agy catalog unavailable — other backends remain configurable.","warning"); }
		let piModels:PiModelChoice[]=[];
		if (allowPiBackend && ctx.modelRegistry) {
			try {
				const catalog=await listPiModels(ctx);
				piModels=catalog.models;
				for(const diagnostic of catalog.diagnostics) ctx.ui.notify("Pi scoped models: "+diagnostic,"warning");
			} catch(error) { ctx.ui.notify("Pi catalog unavailable: "+errorMessage(error),"warning"); }
		}
		let codexModels:CodexModelChoice[]=[];
		try { codexModels=await listCodexModels(); }
		catch(error) { ctx.ui.notify("Codex catalog unavailable: "+errorMessage(error),"warning"); }
		await openBroOverlay<void>(
			ctx,createConfigModal(settings,families,writeSettings,piModels,selected.page,codexModels,{ allowPiBackend }),{mouse:true}
		);
	}
}
