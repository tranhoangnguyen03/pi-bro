#!/usr/bin/env node
/**
 * Offline artifact & isolation probe for the shipped `pi-bro` package:
 * 1. Packs the tarball cleanly (`npm pack --ignore-scripts`).
 * 2. Assembles a stripped production install containing ONLY `dependencies` + `@earendil-works/pi-tui`
 *    and verifies `@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, and `typebox` are absent.
 * 3. Creates the `node_modules/.bin/agy-bro` bin shim and runs `agy-bro --version`, `install --copy`,
 *    `doctor --plain`, and verifies `src/vendor/mermaid.min.js` (without duplicate `dist/vendor/mermaid.min.js`).
 * 4. Deletes `node_modules` completely and probes the copied standalone plugin `hook.js` & `mcp.js`
 *    launched via `mcp_config.json` `${PLUGIN_ROOT}` expansion over stdio.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = mkdtempSync(join(tmpdir(), "pi-bro-artifact-probe-"));

function runOrThrow(cmd, args, options = {}) {
	const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 60_000, ...options });
	if (res.status !== 0) {
		throw new Error(`${cmd} ${args.join(" ")} failed (status ${res.status}):\n${res.stderr || res.stdout || res.error?.message}`);
	}
	return res;
}

function collectRuntimeDeps(repoNodeModules, roots) {
	const needed = new Set();
	const queue = [...roots];
	while (queue.length) {
		const pkgName = queue.shift();
		if (!pkgName || needed.has(pkgName)) continue;
		const pkgDir = join(repoNodeModules, pkgName);
		const pkgJsonPath = join(pkgDir, "package.json");
		if (!existsSync(pkgJsonPath)) continue;
		needed.add(pkgName);
		const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
		for (const depMap of [pkg.dependencies, pkg.optionalDependencies]) {
			if (!depMap || typeof depMap !== "object") continue;
			for (const dep of Object.keys(depMap)) {
				if (!needed.has(dep)) queue.push(dep);
			}
		}
	}
	return needed;
}

try {
	console.log(`[artifact-probe] Running on Node ${process.version}`);
	runOrThrow(process.execPath, [join(root, "scripts", "build-agy.mjs")], { cwd: root });

	const packDir = join(tempRoot, "pack");
	mkdirSync(packDir, { recursive: true });
	const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
	const packOut = runOrThrow(npmCmd, ["pack", "--ignore-scripts", "--pack-destination", packDir], { cwd: root });
	const tgzName = packOut.stdout.trim().split(/\r?\n/).pop();
	assert.ok(tgzName && tgzName.endsWith(".tgz"), `Unexpected npm pack output: ${packOut.stdout}`);
	const tgzPath = join(packDir, tgzName);

	// Assemble an isolated production install WITHOUT pi-coding-agent, pi-ai, or typebox.
	const installRoot = join(tempRoot, "install-root");
	const installModules = join(installRoot, "node_modules");
	const installedPkgDir = join(installModules, "pi-bro");
	mkdirSync(installedPkgDir, { recursive: true });
	runOrThrow("tar", ["-xzf", tgzPath, "--strip-components=1", "-C", installedPkgDir]);

	const unpackedPkg = JSON.parse(readFileSync(join(installedPkgDir, "package.json"), "utf8"));
	assert.equal(unpackedPkg.bin?.["agy-bro"], "./dist/antigravity/cli.js");
	assert.equal(unpackedPkg.peerDependenciesMeta?.["@earendil-works/pi-coding-agent"]?.optional, true);
	assert.equal(unpackedPkg.peerDependenciesMeta?.["@earendil-works/pi-ai"]?.optional, true);
	assert.equal(unpackedPkg.peerDependenciesMeta?.["typebox"]?.optional, true);

	const mermaidPath = join(installedPkgDir, "src", "vendor", "mermaid.min.js");
	assert.ok(existsSync(mermaidPath) && readFileSync(mermaidPath, "utf8").length > 1000, "src/vendor/mermaid.min.js missing");
	assert.equal(existsSync(join(installedPkgDir, "dist", "vendor", "mermaid.min.js")), false, "duplicate dist/vendor/mermaid.min.js should not be packed");

	const runtimePackages = collectRuntimeDeps(join(root, "node_modules"), [
		"@earendil-works/pi-tui",
		...Object.keys(unpackedPkg.dependencies ?? {}),
	]);
	for (const forbidden of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "typebox"]) {
		assert.equal(runtimePackages.has(forbidden), false, `Unexpected transitive runtime dependency: ${forbidden}`);
	}
	for (const pkgName of runtimePackages) {
		const src = join(root, "node_modules", pkgName);
		const dest = join(installModules, pkgName);
		mkdirSync(dirname(dest), { recursive: true });
		cpSync(src, dest, { recursive: true, dereference: true });
	}
	for (const forbidden of ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "typebox"]) {
		assert.equal(existsSync(join(installModules, forbidden)), false, `${forbidden} must not be installed`);
	}

	const binDir = join(installModules, ".bin");
	mkdirSync(binDir, { recursive: true });
	const installedCli = join(installedPkgDir, unpackedPkg.bin["agy-bro"]);
	chmodSync(installedCli, 0o755);
	const binShim = join(binDir, "agy-bro");
	symlinkSync(installedCli, binShim);

	const sharedDir = join(tempRoot, "shared");
	const stateDir = join(tempRoot, "state");
	const agyConfigDir = join(tempRoot, "agy-config");
	const workDir = join(tempRoot, "work");
	const fakeBinDir = join(tempRoot, "fake-bin");
	mkdirSync(sharedDir, { recursive: true });
	mkdirSync(stateDir, { recursive: true });
	mkdirSync(workDir, { recursive: true });
	mkdirSync(fakeBinDir, { recursive: true });
	const fakeAgyPath = join(fakeBinDir, "agy");
	writeFileSync(
		fakeAgyPath,
		`#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.5.27");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("gemini-3.7-flash-low\\tGemini 3.7 Flash (Low)");
  process.exit(0);
}
if (args.includes("/usage")) {
  console.log(JSON.stringify({ status: "SUCCESS", response: "Gemini\\tFlash\\t99%\\t2026-12-11T00:00:00Z" }));
  process.exit(0);
}
process.exit(0);
`,
		"utf8",
	);
	chmodSync(fakeAgyPath, 0o755);

	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: sharedDir,
		PI_BRO_AGY_DIR: stateDir,
		AGY_CONFIG_DIR: agyConfigDir,
		PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
	};

	const ver = runOrThrow(binShim, ["--version"], { cwd: workDir, env });
	assert.equal(ver.stdout.trim(), `agy-bro ${unpackedPkg.version}`);

	runOrThrow(binShim, ["install", "--copy"], { cwd: workDir, env });
	const doc = runOrThrow(binShim, ["doctor", "--plain"], { cwd: workDir, env });
	assert.match(doc.stdout, /# Bro doctor/);
	assert.match(doc.stdout, /Antigravity plugin/);
	assert.doesNotMatch(doc.stdout, /Guided review/);
	assert.doesNotMatch(doc.stdout, /\/bro (?:config|doctor)/);

	// Delete node_modules completely and probe copied standalone plugin bundles via manifest config!
	rmSync(installModules, { recursive: true, force: true });
	const copiedPluginDir = join(agyConfigDir, "plugins", "pi-bro");
	const copiedHook = join(copiedPluginDir, "dist", "hook.js");
	const mcpConfig = JSON.parse(readFileSync(join(copiedPluginDir, "mcp_config.json"), "utf8"));
	const serverCfg = mcpConfig.mcpServers["pi-bro"];
	const mcpArgs = serverCfg.args.map((arg) => arg.replaceAll("${PLUGIN_ROOT}", copiedPluginDir));

	const transcriptPath = join(workDir, "transcript_full.jsonl");
	writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "Hi" })}\n`);
	writeFileSync(
		join(sharedDir, "bro-memories.json"),
		JSON.stringify({
			version: 1,
			revision: 1,
			entries: [
				{ id: "m-artifact1", title: "Node check", summary: "Standalone plugin works without node_modules.", background: "Verified.", createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" },
			],
		}),
	);

	const hookManifest = JSON.parse(readFileSync(join(copiedPluginDir, "hooks.json"), "utf8"));
	assert.equal(hookManifest["pi-bro"]?.PreToolUse, undefined, "PreToolUse must not be registered");

	const hookOut = runOrThrow(process.execPath, [copiedHook], {
		cwd: workDir,
		env,
		input: JSON.stringify({ hookEventName: "SessionStart", conversationId: "conv-art", transcriptPath, cwd: workDir }),
	});
	assert.deepEqual(JSON.parse(hookOut.stdout.trim()), {});

	const preInvOut = runOrThrow(process.execPath, [copiedHook], {
		cwd: workDir,
		env,
		input: JSON.stringify({
			hookEventName: "PreInvocation",
			conversationId: "conv-art",
			transcriptPath,
			cwd: workDir,
		}),
	});
	assert.deepEqual(JSON.parse(preInvOut.stdout.trim()), {});

	// Probe standalone mcp.js over stdio from unrelated workDir without any node_modules directory!
	const mcpChild = spawn(serverCfg.command, mcpArgs, { cwd: workDir, env, stdio: ["pipe", "pipe", "pipe"] });
	const mcpLines = [];
	try {
		await new Promise((resolveDone, rejectDone) => {
			let buf = "";
			const timer = setTimeout(() => rejectDone(new Error("MCP probe timed out")), 10_000);
			mcpChild.stdout.setEncoding("utf8");
			mcpChild.stdout.on("data", (chunk) => {
				buf += chunk;
				let nl;
				while ((nl = buf.indexOf("\n")) !== -1) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (!line) continue;
					mcpLines.push(JSON.parse(line));
					if (mcpLines.length === 4) {
						clearTimeout(timer);
						resolveDone();
					}
				}
			});
			mcpChild.once("error", (err) => {
				clearTimeout(timer);
				rejectDone(err);
			});
			mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
			mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
			mcpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "about_user", arguments: {} } })}\n`);
			mcpChild.stdin.write(`${JSON.stringify({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "bro_advisor",
					arguments: { _bro_conv: "conv-art", _bro_transcript: transcriptPath, _bro_cwd: workDir },
				},
			})}\n`);
		});
	} finally {
		mcpChild.stdin.end();
		await new Promise((resolveExit) => {
			if (mcpChild.exitCode !== null) return resolveExit();
			const killTimer = setTimeout(() => {
				try { mcpChild.kill("SIGKILL"); } catch {}
				resolveExit();
			}, 2_000);
			mcpChild.once("close", () => {
				clearTimeout(killTimer);
				resolveExit();
			});
		});
	}

	const byId = new Map(mcpLines.map((msg) => [msg.id, msg]));
	assert.equal(byId.get(1).result.serverInfo.name, "pi-bro");
	assert.equal(byId.get(1).result.serverInfo.version, unpackedPkg.version);
	assert.equal(byId.get(1).result.protocolVersion, "2025-06-18");
	assert.deepEqual(byId.get(2).result.tools.map((t) => t.name), ["about_user", "bro_advisor"]);
	assert.match(byId.get(3).result.content[0].text, /Standalone plugin works without node_modules/);
	assert.equal(byId.get(4).result.isError, true);
	assert.match(byId.get(4).result.content[0].text, /antigravity\.google\/conversation_id/);
	console.log(`[artifact-probe] PASS on Node ${process.version} (zero Pi SDK / typebox packages; standalone plugin verified with node_modules deleted)`);
} finally {
	rmSync(tempRoot, { recursive: true, force: true });
}
