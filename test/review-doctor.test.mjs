import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { bro, doctor } from "./test-build.mjs";

test("doctor probes each backend selected only by the review capability", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	await mkdir(directory, { recursive: true });
	for (const backend of ["agy", "claude", "codex"]) {
		const other = backend === "agy" ? "claude" : "agy";
		await writeFile(
			join(directory, "bro-settings.json"),
			JSON.stringify({
				version: 2,
				default: { backend: other, model: "test", effort: "default" },
				overrides: { review: { backend, model: "test", effort: "default" } },
			}),
		);
		const calls = [];
		const pi = {
			getAllTools: () => [],
			getActiveTools: () => [],
			exec: async (command, args) => {
				calls.push({ command, args });
				throw Error("offline probe fixture");
			},
		};
		const ctx = { sessionManager: { getBranch: () => [] } };
		const report = await bro.doctorReport(pi, ctx, new AbortController().signal);
		assert.ok(
			calls.some((call) => call.command === backend),
			`${backend} review override must be probed`,
		);
		assert.deepEqual(new Set(calls.map(({ command }) => command)), new Set([backend, other]),
			"Doctor must probe selected backends only, never unrelated installed CLIs");
		if (["claude", "codex"].includes(backend)) {
			assert.ok(calls.some(({ command, args }) => command === backend &&
				args.includes(backend === "claude" ? "auth" : "login")),
				"a backend with an auth status API must probe it explicitly");
		}
		if (backend === "claude") {
			// File-only backends get no advisory at all: not the shell-sandbox wording, not a review line.
			assert.doesNotMatch(report, /sandboxed shell|Guided Review on claude/);
		} else {
			// The advisory names the backend actually selected, so a wrong-backend regression fails here.
			assert.match(report, new RegExp(`Guided Review on ${backend} uses sandboxed shell`));
		}
	}
});

test("sandboxed review backend is informational and does not make a healthy installation fail", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	await mkdir(directory, { recursive: true });
	for (const backend of ["agy", "codex"]) {
		await writeFile(
			join(directory, "bro-settings.json"),
			JSON.stringify({ version: 2, default: { backend, model: "test", effort: "default" } }),
		);
		const pi = {
			getAllTools: () => [],
			getActiveTools: () => [],
			exec: async (_command, args) => ({
				code: 0,
				killed: false,
				stderr: "",
				stdout:
					args[0] === "models"
						? "test\tTest"
						: args.includes("/usage")
							? JSON.stringify({ status: "SUCCESS", response: "Fixture\tRequests\t100" })
							: args[0] === "login"
								? "Logged in"
								: "1.3.3",
			}),
		};
		const report = await bro.doctorReport(
			pi,
			{ sessionManager: { getBranch: () => [] } },
			new AbortController().signal,
		);
		assert.match(report, /Bro is ready\./, backend);
		assert.doesNotMatch(report, /Bro needs attention|✗/);
		assert.match(
			report,
			new RegExp(`- ℹ \\*\\*Guided review:\\*\\* Guided Review on ${backend} uses sandboxed shell`),
		);
		assert.doesNotMatch(report, /needs a Claude or Muse override/);
	}
});

// Pi is in-process, so its doctor probes never spawn a CLI and never run a model turn. These fakes
// mirror the host registry surface the probes touch: provider registration, model lookup, auth.
const piRegistry = (models) => {
	const byKey = new Map(models.map((m) => [`${m.provider}/${m.id}`, m]));
	return {
		getRegisteredProviderIds: () => [],
		getRegisteredNativeProvider: () => undefined,
		getRegisteredProviderConfig: () => undefined,
		getAll: () => [...byKey.values()],
		getAvailable: () => [...byKey.values()].filter((m) => m.auth !== false),
		getProviderAuthStatus: () => ({ source: "stored" }),
		getApiKeyForProvider: async () => undefined,
		find: (provider, id) => byKey.get(`${provider}/${id}`),
		hasConfiguredAuth: (model) => byKey.get(`${model.provider}/${model.id}`)?.auth !== false && byKey.has(`${model.provider}/${model.id}`),
	};
};

async function piDoctor(models, settingsJson, scopedModels = []) {
	const directory = process.env.PI_CODING_AGENT_DIR;
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "bro-settings.json"), JSON.stringify(settingsJson));
	const calls = [];
	const pi = {
		getAllTools: () => [],
		getActiveTools: () => [],
		exec: async (command) => {
			calls.push(command);
			throw Error("Pi must never spawn a CLI");
		},
	};
	const report = await bro.doctorReport(
		pi,
		{ cwd: directory, modelRegistry: piRegistry(models), scopedModels, sessionManager: { getBranch: () => [] } },
		new AbortController().signal,
	);
	return { report, calls };
}

test("Pi doctor validates the selected physical model without spawning a CLI", async () => {
	const { report, calls } = await piDoctor(
		[
			{ provider: "openai-codex", id: "gpt-5.6-sol", api: "openai-responses", reasoning: true },
			{ provider: "pi", id: "router", api: "pi-virtual" },
		],
		{ version: 2, default: { backend: "pi", model: "openai-codex/gpt-5.6-sol", effort: "high" } },
		[{ model: { provider: "openai-codex", id: "gpt-5.6-sol" } }],
	);
	assert.deepEqual(calls, []);
	assert.match(report, /- ✓ \*\*Selected model:\*\* pi `openai-codex\/gpt-5\.6-sol`/);
	assert.match(report, /- ✓ \*\*Reasoning effort:\*\* high/);
	assert.match(report, /- ✓ \*\*Pi model catalog:\*\*/);
	assert.match(report, /- ✓ \*\*Explain:\*\* .*in your scoped models · tools: no tools/);
	assert.match(report, /- ✓ \*\*Btw:\*\* .*tools: none in conversation-only; read\/bash\/edit\/write in the workspace in full permission/);
	// File-only review: Pi gets no sandboxed-shell advisory.
	assert.doesNotMatch(report, /sandboxed shell|Guided Review on pi/);
});

test("Pi doctor fails a virtual model, a shapeless model, and missing auth", async () => {
	for (const [model, want] of [
		["pi/router", /unavailable or virtual/],
		["no-slash", /is not a `<provider>\/<id>`/],
		["openai-codex/gpt-5.6-sol", /has no configured auth/],
	]) {
		const { report } = await piDoctor(
			[
				{ provider: "pi", id: "router", api: "pi-virtual" },
				{ provider: "openai-codex", id: "gpt-5.6-sol", api: "openai-responses", auth: false },
			],
			{ version: 2, default: { backend: "pi", model, effort: "default" } },
		);
		assert.match(report, /Bro needs attention/, model);
		assert.match(report, want, model);
	}
});

test("Pi doctor reports review tools as file-only and the advisor toolset as workspace tools", async () => {
	const { report } = await piDoctor(
		[{ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", reasoning: true }],
		{
			version: 2,
			default: { backend: "pi", model: "anthropic/claude-sonnet-4-5", effort: "default" },
			overrides: {
				review: { backend: "pi", model: "anthropic/claude-sonnet-4-5", effort: "default" },
				advisor: { backend: "pi", model: "anthropic/claude-sonnet-4-5", effort: "default" },
			},
		},
	);
	assert.match(report, /- ✓ \*\*Guided review:\*\* override pi .*tools: read\/grep\/find\/ls in the captured checkout, no shell/);
	assert.match(report, /- ✓ \*\*Advisor:\*\* override pi .*tools: read\/bash\/edit\/write in the workspace/);
	assert.match(report, /- ✓ \*\*Advisor compatibility:\*\* Pi backend/);
	assert.doesNotMatch(report, /sandboxed shell/);
});

test("Pi doctor reports the effective effort instead of a blanket clamp claim", async () => {
	// A model that supports every level: the requested effort is reported unchanged.
	const supported = await piDoctor(
		[{ provider: "anthropic", id: "claude-sonnet-4-5", api: "anthropic-messages", reasoning: true }],
		{ version: 2, default: { backend: "pi", model: "anthropic/claude-sonnet-4-5", effort: "high" } },
	);
	assert.match(supported.report, /- ✓ \*\*Reasoning effort:\*\* high$/m);
	assert.doesNotMatch(supported.report, /Reasoning effort:\*\* high →/);

	// A model that cannot reason runs at "off", which must be visible rather than hidden.
	const noReasoning = await piDoctor(
		[{ provider: "anthropic", id: "plain", api: "anthropic-messages", reasoning: false }],
		{ version: 2, default: { backend: "pi", model: "anthropic/plain", effort: "high" } },
	);
	assert.match(noReasoning.report, /- ✓ \*\*Reasoning effort:\*\* high → off \(clamped\)/);

	// A model that only offers "low" must show the clamp upward-checked level.
	const lowOnly = await piDoctor(
		[{ provider: "anthropic", id: "low-only", api: "anthropic-messages", reasoning: true, thinkingLevelMap: { medium: null, high: null, xhigh: null, max: null } }],
		{ version: 2, default: { backend: "pi", model: "anthropic/low-only", effort: "high" } },
	);
	assert.match(lowOnly.report, /- ✓ \*\*Reasoning effort:\*\* high → low \(clamped\)/);
});

test("Pi catalog honors workspace trust, including a throwing trust getter", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	const workspace = await mkdtemp(join(directory, "pi-trust-"));
	await mkdir(join(workspace, ".pi"));
	await writeFile(join(workspace, ".pi", "settings.json"), JSON.stringify({ enabledModels: ["repo-controlled/missing"] }));
	const globalSettings = join(directory, "settings.json");
	await writeFile(globalSettings, JSON.stringify({ enabledModels: ["global-only/missing"] }));
	try {
		for (const [isProjectTrusted, expected] of [
			[() => true, "repo-controlled/missing"],
			[() => false, "global-only/missing"],
			[() => { throw Error("stale context"); }, "global-only/missing"],
			[undefined, "repo-controlled/missing"],
		]) {
			const catalog = await doctor.listPiModels({ cwd: workspace, modelRegistry: piRegistry([]), isProjectTrusted });
			assert.equal(catalog.scope, "scoped");
			assert.deepEqual(catalog.models, []);
			assert.ok(catalog.diagnostics.some((message) => message.includes(expected)), JSON.stringify(catalog.diagnostics));
		}
	} finally {
		await rm(workspace, { recursive: true, force: true });
		await rm(globalSettings, { force: true });
	}
});

test("Pi doctor respects host reload: disk auth changes cannot create a model absent from its registry", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	const modelsPath = join(directory, "models.json");
	const authPath = join(directory, "auth.json");
	const settings = { version: 2, default: { backend: "pi", model: "doctor-disk/fresh", effort: "default" } };
	const hostModel = { provider: "doctor-disk", id: "fresh", api: "openai-completions",
		baseUrl: "https://example.invalid/v1", auth: false };
	await writeFile(modelsPath, JSON.stringify({ providers: {
		"doctor-disk": { api: "openai-completions", baseUrl: "https://example.invalid/v1", models: [{ id: "fresh" }] },
	} }));
	try {
		const missingAuth = await piDoctor([hostModel], settings);
		assert.match(missingAuth.report, /- ✗ \*\*Selected model:\*\* .*has no configured auth/);
		assert.match(missingAuth.report, /- ✗ \*\*Explain:\*\* .*has no configured auth/);

		await writeFile(authPath, JSON.stringify({ "doctor-disk": { type: "api_key", key: "offline-fixture" } }));
		// Until the host refreshes models.json, its registry remains authoritative.
		const stale = await piDoctor([], settings);
		assert.deepEqual(stale.calls, []);
		assert.match(stale.report, /- ✗ \*\*Selected model:\*\* .*unavailable or virtual/);
		assert.match(stale.report, /- ✗ \*\*Explain:\*\* .*unavailable or virtual/);
		assert.match(stale.report, /- ✓ \*\*Pi model catalog:\*\* 0 physical models/);

		// A host reload makes the same model and now-authenticated source visible.
		const { report, calls } = await piDoctor([{ ...hostModel, auth: true }], settings);
		assert.deepEqual(calls, []);
		assert.match(report, /- ✓ \*\*Pi model catalog:\*\* [1-9]/);
		assert.match(report, /- ✓ \*\*Selected model:\*\* pi \`doctor-disk\/fresh\`/);
		assert.match(report, /- ✓ \*\*Explain:\*\* pi \`doctor-disk\/fresh\`/);
		assert.match(report, /- ✓ \*\*Guided review:\*\* pi \`doctor-disk\/fresh\`/);
		assert.doesNotMatch(report, /✗/);
	} finally {
		await rm(modelsPath, { force: true });
		await rm(authPath, { force: true });
	}
});

test("Pi picker follows host model scope even without file enabledModels, ignoring conflicting disk scope", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	const settingsPath = join(directory, "settings.json");
	const hostOnly = { provider: "host", id: "selected", name: "Host selected", api: "openai-completions" };
	const diskOnly = { provider: "disk", id: "other", name: "Disk other", api: "openai-completions" };
	const registry = piRegistry([hostOnly, diskOnly]);
	const ctx = { cwd: directory, modelRegistry: registry,
		scopedModels: [{ model: hostOnly, thinkingLevel: "high" }] };
	try {
		await rm(settingsPath, { force: true });
		const launched = await doctor.listPiModels(ctx);
		assert.equal(launched.scope, "scoped", "launch-time scope must apply without enabledModels");
		assert.deepEqual(launched.models.map(m => m.value), ["host/selected"]);
		assert.deepEqual(launched.diagnostics, []);

		await writeFile(settingsPath, JSON.stringify({ enabledModels: ["disk/other"] }));
		const conflicting = await doctor.listPiModels(ctx);
		assert.deepEqual(conflicting.models.map(m => m.value), ["host/selected"],
			"host scope outranks separately read file patterns");
		assert.deepEqual(conflicting.diagnostics, [],
			"file-only matches must not be reported as host-scope diagnostics");

		const staleScoped = await doctor.listPiModels({
			cwd: directory, modelRegistry: piRegistry([hostOnly]),
			scopedModels: [{ model: diskOnly }],
		});
		assert.equal(staleScoped.scope, "scoped");
		assert.deepEqual(staleScoped.models, [],
			"removed host-scoped models must not become selectable or trigger unscoped fallback");
		assert.match(staleScoped.diagnostics.join(" "), /no longer available/);
	} finally {
		await rm(settingsPath, { force: true });
	}
});

test("Pi picker distinguishes unscoped models from an explicitly empty host scope", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	const settingsPath = join(directory, "settings.json");
	const model = { provider: "host", id: "available", api: "openai-completions" };
	const registry = piRegistry([model]);
	try {
		await rm(settingsPath, { force: true });
		const all = await doctor.listPiModels({ cwd: directory, modelRegistry: registry, scopedModels: [] });
		assert.equal(all.scope, "available");
		assert.deepEqual(all.models.map(m => m.value), ["host/available"]);

		await writeFile(settingsPath, JSON.stringify({ enabledModels: ["host/available"] }));
		const empty = await doctor.listPiModels({ cwd: directory, modelRegistry: registry, scopedModels: [] });
		assert.equal(empty.scope, "scoped");
		assert.deepEqual(empty.models, [], "empty host scope must never fall back to available models");
		assert.match(empty.diagnostics.join(" "), /active host has no scoped models/);
	} finally {
		await rm(settingsPath, { force: true });
	}
});

test("doctor passes custom Agy models absent from agy models and reports Codex models_cache.json status", async () => {
	const directory = process.env.PI_CODING_AGENT_DIR;
	await mkdir(directory, { recursive: true });
	const codexHome = await mkdtemp(join(directory, "codex-home-"));
	const prevCodexHome = process.env.CODEX_HOME;
	process.env.CODEX_HOME = codexHome;
	try {
		await writeFile(
			join(directory, "bro-settings.json"),
			JSON.stringify({
				version: 2,
				default: { backend: "agy", model: "gemini-4-neon", effort: "high" },
				overrides: {
					advisor: { backend: "agy", model: "gemini-4-carbon", effort: "xhigh" },
					review: { backend: "codex", model: "gpt-6.1-sol", effort: "high" },
				},
			}),
		);
		await writeFile(
			join(codexHome, "models_cache.json"),
			JSON.stringify({ models: [{ slug: "gpt-6.1-sol", display_name: "GPT-6.1-Sol", visibility: "list" }] }),
		);
		const pi = {
			getAllTools: () => [],
			getActiveTools: () => [],
			exec: async (_command, args) => ({
				code: 0,
				killed: false,
				stderr: "",
				stdout:
					args[0] === "models"
						? "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)"
						: args.includes("/usage")
							? JSON.stringify({ status: "SUCCESS", response: "Fixture\tRequests\t100" })
							: args[0] === "login"
								? "Logged in"
								: "1.5.20",
			}),
		};
		const report = await bro.doctorReport(pi, { sessionManager: { getBranch: () => [] } }, new AbortController().signal);
		assert.match(report, /Bro is ready\./);
		assert.doesNotMatch(report, /✗/);
		assert.match(report, /Selected model:\*\* agy `gemini-4-neon` \(custom — not in `agy models` catalog\)/);
		assert.match(report, /Advisor:\*\* override agy `gemini-4-carbon` \(xhigh\) · custom — not in `agy models` catalog/);
		assert.match(report, /Codex model catalog:\*\* 1 model cached in models_cache\.json/);

		// Malformed Codex cache fails Doctor visibly instead of hiding it.
		await writeFile(join(codexHome, "models_cache.json"), "{bad json");
		const brokenReport = await bro.doctorReport(pi, { sessionManager: { getBranch: () => [] } }, new AbortController().signal);
		assert.match(brokenReport, /✗ \*\*Codex model catalog:\*\*/);
		assert.match(brokenReport, /Bro needs attention\./);
	} finally {
		if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
		else process.env.CODEX_HOME = prevCodexHome;
		await rm(codexHome, { recursive: true, force: true });
	}
});
