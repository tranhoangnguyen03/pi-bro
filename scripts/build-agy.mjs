#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distDir = join(root, "dist");
const pluginDir = join(root, "plugins", "antigravity");
const pluginDistDir = join(pluginDir, "dist");

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const pluginManifest = JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8"));
if (pluginManifest.version !== pkg.version) {
	throw new Error(
		`Version mismatch: package.json is ${pkg.version} but plugins/antigravity/plugin.json is ${pluginManifest.version}`,
	);
}

rmSync(distDir, { recursive: true, force: true });
rmSync(pluginDistDir, { recursive: true, force: true });

const tscBin = join(root, "node_modules", "typescript", "bin", "tsc");
const tscResult = spawnSync(process.execPath, [tscBin, "-p", join(root, "tsconfig.agy.json")], {
	cwd: root,
	stdio: "inherit",
});
if (tscResult.status !== 0) {
	process.exit(tscResult.status ?? 1);
}

const cliOut = join(distDir, "antigravity", "cli.js");
chmodSync(cliOut, 0o755);

const stubPiBackendPlugin = {
	name: "stub-pi-backend",
	setup(pluginBuild) {
		pluginBuild.onResolve({ filter: /(?:^|\/)backends\/pi\.ts$/ }, (args) => ({
			path: args.path,
			namespace: "pi-stub",
		}));
		pluginBuild.onLoad({ filter: /.*/, namespace: "pi-stub" }, () => ({
			contents: [
				"export async function executePi() {",
				'  return { status: "failure", message: "The in-process Pi backend is unavailable in Antigravity." };',
				"}",
			].join("\n"),
			loader: "js",
		}));
	},
};

mkdirSync(pluginDistDir, { recursive: true });

const sharedBundleOptions = {
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	define: {
		__BRO_PKG_VERSION__: JSON.stringify(pkg.version),
	},
	plugins: [stubPiBackendPlugin],
	logLevel: "warning",
};

await Promise.all([
	build({
		...sharedBundleOptions,
		entryPoints: [join(root, "src", "antigravity", "hook.ts")],
		outfile: join(pluginDistDir, "hook.js"),
	}),
	build({
		...sharedBundleOptions,
		entryPoints: [join(root, "src", "antigravity", "mcp.ts")],
		outfile: join(pluginDistDir, "mcp.js"),
	}),
]);

for (const bundleName of ["hook.js", "mcp.js"]) {
	const bundlePath = join(pluginDistDir, bundleName);
	const code = readFileSync(bundlePath, "utf8");

	for (const match of code.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^;"'\n]*\s+from\s+)?["']([^"']+)["']/g)) {
		const spec = match[1];
		if (!spec.startsWith("node:")) {
			throw new Error(`${bundlePath} has non-builtin static import specifier: ${spec}`);
		}
	}
	for (const match of code.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) {
		const spec = match[1];
		if (!spec.startsWith("node:")) {
			throw new Error(`${bundlePath} has non-builtin require specifier: ${spec}`);
		}
	}
	if (/\bimport\(\s*["'](?:@earendil-works\/|typebox["'])/.test(code)) {
		throw new Error(`${bundlePath} contains literal Pi/typebox dynamic import`);
	}
	if (code.includes("pi-coding-agent")) {
		throw new Error(`${bundlePath} must not reference @earendil-works/pi-coding-agent at runtime`);
	}
}
