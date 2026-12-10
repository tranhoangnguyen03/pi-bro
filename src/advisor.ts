import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { setPiHostContext } from "./backend.ts";
import {
	ADVISOR_STATUS_BAR_KEY,
	ADVISOR_TOOL_NAME,
	advisorActivityPreview,
	advisorAttemptLabel,
	buildAdvisorSnapshotFromInput,
	isPiAdvisorToolCall,
	MAX_ADVISOR_SNAPSHOT_CHARS,
	readAdvisorSteering,
	resolveAdvisorState,
	runAdvisor,
	type AdvisorSnapshotResult,
	type AdvisorToolDetails,
} from "./advisor-core.ts";
import { buildAdvisorPrompt } from "./prompt.ts";
import { readSettings, selectionForCapability } from "./settings.ts";
import { getBroMarkdownTheme } from "./ui-host.ts";

export * from "./advisor-core.ts";

export function buildAdvisorSnapshot(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	maxChars = MAX_ADVISOR_SNAPSHOT_CHARS,
): AdvisorSnapshotResult {
	const activeToolNames = new Set(pi.getActiveTools().filter((name) => name !== ADVISOR_TOOL_NAME));
	const tools = pi.getAllTools().filter((tool) => activeToolNames.has(tool.name));
	return buildAdvisorSnapshotFromInput({
		systemPrompt: ctx.getSystemPrompt(),
		tools,
		entries: ctx.sessionManager.buildContextEntries() as unknown as readonly Record<string, unknown>[],
		isSelfToolCall: (name) => isPiAdvisorToolCall(name),
		maxChars,
	});
}

export function registerAdvisorTool(pi: ExtensionAPI): void {
	pi.registerTool({
		name: ADVISOR_TOOL_NAME,
		label: "Bro advisor",
		description:
			"Consult a fresh, independent process of the configured advisor backend for a second opinion mid-task. It has real, unsandboxed tool access in the current workspace (read files, search, run commands) with permissions auto-approved, and is instructed to use the captured snapshot first, inspect the workspace only when needed, and leave edits to you — that is a behavioral instruction to the advisor, not an enforced restriction, so treat its findings as advice rather than a delegated implementation. No need to prepare a summary or evidence first: Bro automatically captures your system instructions, active tools, and the conversation so far, plus any human-set steering priorities, and sends them to the advisor.",
		promptSnippet: "Consult a fresh configured-backend process for a second opinion mid-task; it reviews the captured session snapshot, can inspect the workspace when needed, and returns advice",
		promptGuidelines: [
			"Use bro_advisor when the user asks for an independent opinion, or when one would likely settle real uncertainty or catch a costly mistake. Routine decisions do not require consultation.",
			"bro_advisor's question parameter is optional — Bro captures context automatically, so you do not need to prepare a summary or evidence before calling.",
			"Any human-set steering priorities are applied automatically by bro_advisor; you don't need to relay or repeat them.",
			"bro_advisor is instructed to only return advice and leave edits to you — that instruction is not enforced, so verify its findings yourself rather than treating them as a completed implementation.",
		],
		parameters: Type.Object({
			question: Type.Optional(
				Type.String({ description: "Optional question to focus the consultation on. Leave unset to ask for general advice on the current state." }),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const toolStartedAt = Date.now();
			// The in-process Pi backend needs the host registry; publish it before any consultation.
			setPiHostContext(ctx);
			const state = resolveAdvisorState(ctx.sessionManager.getBranch());
			const durableSteering = await readAdvisorSteering();
			const settings = await readSettings();
			const selection = selectionForCapability(settings, "advisor");
			const backend = selection.backend ?? "agy";
			const snapshotStartedAt = Date.now();
			const snapshot = buildAdvisorSnapshot(ctx, pi);
			const snapshotMs = Date.now() - snapshotStartedAt;
			const prompt = buildAdvisorPrompt({ durable: durableSteering, session: state.steering }, snapshot.text, params?.question);
			const hasDurable = Boolean(durableSteering.trim());
			const hasSession = Boolean(state.steering.trim());
			let lastProgress: AdvisorToolDetails = { status: "investigating", elapsedMs: 0, backend };
			try {
				const run = await runAdvisor(
					prompt,
					selection,
					ctx.cwd,
					signal ?? new AbortController().signal,
					undefined,
					(details) => {
						lastProgress = { ...details, backend };
						const label = advisorAttemptLabel(lastProgress);
						onUpdate?.({
							content: [{ type: "text", text: label }],
							details: lastProgress,
						});
						// A host's tool-card renderer may replace onUpdate's partial renderResult with its
						// own generic placeholder for the whole run (observed with pi-cc-extensions' default
						// mode, which hardcodes "Pending…" for every isPartial tool result unless the tool
						// is opted into its excludeRenderers list). The footer/status bar is a separate,
						// host-owned surface that no such tool-card override touches, so mirror progress
						// there too as a fallback the user can see regardless of that renderer choice.
						ctx.ui.setStatus(ADVISOR_STATUS_BAR_KEY, label);
					},
				);
				const totalDurationMs = Date.now() - toolStartedAt;
				const effort = selection.effort ?? "model default";
				const compactionNote = !snapshot.hadCompaction
					? "no Pi compaction summary present"
					: snapshot.compactionSummaryPreserved
						? "Pi compaction summaries replace earlier turns"
						: "Pi compaction summary was omitted for snapshot budget";
				const omissions = `image/reasoning bodies omitted when present; ${compactionNote}`;
				const details: AdvisorToolDetails = {
					...lastProgress,
					status: "done",
					backend,
					model: selection.model,
					effort,
					durationMs: totalDurationMs,
					snapshotMs,
					...(run.preflightMs !== undefined ? { preflightMs: run.preflightMs, preflightCached: run.preflightCached } : {}),
					...(run.firstActivityMs !== undefined ? { firstActivityMs: run.firstActivityMs } : {}),
					cwd: ctx.cwd,
					steeringIncluded: hasDurable || hasSession,
					steeringSources: { durable: hasDurable, session: hasSession },
					snapshotChars: snapshot.text.length,
					rawSnapshotChars: snapshot.rawChars,
					broTruncated: snapshot.broTruncated,
					compactedEntries: snapshot.compactedEntries,
					omittedEntries: snapshot.omittedEntries,
					omissions,
					// run.activityCount is the exact final total; lastProgress's may lag behind by up to
					// the activity throttle window.
					activityCount: run.activityCount,
				};
				// The backend qualifier appears only off Agy, keeping the Agy header concise.
				const header = `Bro advisor · ${backend === "agy" ? "" : `backend: ${backend} · `}model: ${selection.model} · effort: ${effort} · ${Math.ceil(totalDurationMs / 1_000)}s`;
				const steeringSummary = hasDurable && hasSession
					? "included (durable+session)"
					: hasDurable
						? "included (durable)"
						: hasSession
							? "included"
							: "none";
				const truncationParts: string[] = [];
				if (snapshot.compactedEntries > 0) truncationParts.push(`compacted ${snapshot.compactedEntries} entries`);
				if (snapshot.omittedEntries > 0) truncationParts.push(`omitted ${snapshot.omittedEntries} entries`);
				if (snapshot.compactedMetadata) truncationParts.push("shortened system/tools metadata");
				const truncationSummary = snapshot.broTruncated
					? `${truncationParts.join(", ") || "compacted"} (${snapshot.rawChars} → ${snapshot.text.length} chars)`
					: "none";
				const context = `Context · cwd: ${JSON.stringify(ctx.cwd)} · steering: ${steeringSummary} · snapshot: ${snapshot.text.length} chars · Bro truncation: ${truncationSummary} · omissions: ${omissions}`;
				return { content: [{ type: "text", text: `${header}\n${context}\n\n${run.advice}` }], details };
			} finally {
				ctx.ui.setStatus(ADVISOR_STATUS_BAR_KEY, undefined);
			}
		},
		renderCall(args, theme) {
			const question = args.question?.trim();
			return new Text(theme.fg("dim", question ? `Bro advisor · ${question}` : "Bro advisor · consulting…"));
		},
		renderResult(result, options, theme) {
			const details = result.details as AdvisorToolDetails | undefined;
			if (options.isPartial) {
				const label = new Text(theme.fg("dim", details ? advisorAttemptLabel(details) : "Bro advisor · investigating…"));
				// Expanded + running: the simplest native tail -- one dim line per bounded recent
				// activity label, nothing fancier than the compact renderer above.
				if (!options.expanded || !details?.activity?.length) return label;
				const container = new Container();
				container.addChild(label);
				for (const line of details.activity) {
					container.addChild(new Text(theme.fg("dim", `  ${advisorActivityPreview(line)}`)));
				}
				return container;
			}
			if (!options.expanded && details?.status === "done") return new Text(theme.fg("accent", advisorAttemptLabel(details)));
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			if (!options.expanded) {
				const firstLine = text.split("\n").find((line) => line.trim()) ?? "(no advice)";
				return new Text(`${theme.fg("accent", "Bro advisor")}${theme.fg("dim", ` · ${firstLine}`)}`);
			}
			return new Markdown(text, 0, 0, getBroMarkdownTheme());
		},
	});
}
