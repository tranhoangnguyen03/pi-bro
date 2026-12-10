/** Automatic same-model second look. One actionable alert or silence, with inspectable evidence. */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeContext } from "@earendil-works/pi-ai";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { openBroOverlay } from "./modal-kit.ts";
import { hasBroCustomUi } from "./ui-capabilities.ts";
import {
  allowBranchAutomaticChecks, buildOverthinkReviewContext,
  formatOverthinkFinding, formatOverthinkPreview, overthinkContextPosition,
  overthinkPrompt, parseOverthinkFinding, readGlobalOverthink,
  readOverthinkUsage, resolveOverthinkSession, saveOverthinkFailure, saveOverthinkNote,
  shouldRunAutomaticOverthink,
  type OverthinkFinding, type OverthinkGlobal, type OverthinkNote, type OverthinkPromptOptions,
} from "./overthink-state.ts";
import { createOverthinkViewer, usageStatus, type OverthinkViewerSnapshot } from "./overthink-viewer.ts";
import { readPreferences } from "./settings.ts";
import { errorMessage } from "./util.ts";

export { createOverthinkViewer, usageStatus, type OverthinkViewerSnapshot };

export const MIN_TOOL_RESULTS = 3;
export type OverthinkGate = "all" | "substantive";
// shortcut: pilot checks all normally settled turns; switch to "substantive" if eval rejects broader coverage.
export const PILOT_OVERTHINK_GATE: OverthinkGate = "all";

const WIDGET = "bro-overthink";
const NOTE_TIMEOUT_MS = 90_000;
const MAX_PREVIEW_FINDING_LINES = 6;

type CheckContext = ExtensionContext | ExtensionCommandContext;

export type OverthinkRunEvidence = { toolResults: number; normalFinish: boolean };

/** Collect evidence at each agent_end, but never start a check until agent_settled. */
export function accumulateOverthinkEvidence(
  prior: OverthinkRunEvidence | undefined,
  event: { messages: readonly { role: string; stopReason?: string }[] },
): OverthinkRunEvidence {
  const last = event.messages.at(-1);
  return {
    toolResults: (prior?.toolResults ?? 0) + event.messages.filter(m => m.role === "toolResult").length,
    normalFinish: last?.role === "assistant" && last.stopReason === "stop",
  };
}

export function overthinkReady(
  evidence: OverthinkRunEvidence | undefined,
  aborted: boolean,
  pending: boolean,
  gate: OverthinkGate = PILOT_OVERTHINK_GATE,
): boolean {
  if (aborted || pending || !evidence?.normalFinish) return false;
  return gate === "substantive" ? evidence.toolResults >= MIN_TOOL_RESULTS : true;
}

function wrapPreviewFinding(text: string, width: number): string[] {
  const lines = wrapTextWithAnsi(text.replace(/\s+/g, " ").trim(), width);
  if (lines.length <= MAX_PREVIEW_FINDING_LINES) return lines;
  const kept = lines.slice(0, MAX_PREVIEW_FINDING_LINES);
  const last = kept[kept.length - 1]!;
  kept[kept.length - 1] = last.length > 1 ? last.slice(0, Math.max(1, width - 1)) + "…" : "…";
  return kept;
}

function noteWidget(ctx: CheckContext, finding?: OverthinkFinding, sourcePosition?: string): void {
  if (ctx.mode !== "tui") return;
  ctx.ui.setWidget(WIDGET, finding
    ? (_tui, theme) => ({
        invalidate() {},
        render(width: number) {
          // Hide immediately if compaction, context edits, or later messages moved the branch.
          if (sourcePosition && overthinkContextPosition(ctx.sessionManager.getBranch()) !== sourcePosition) {
            return [];
          }
          const { header } = formatOverthinkPreview(finding);
          const bodyWidth = Math.max(12, width - 2);
          const findingLines = wrapPreviewFinding(finding.finding, bodyWidth);
          const nextMoveLines = wrapTextWithAnsi(finding.nextMove.replace(/\s+/g, " ").trim(), bodyWidth);
          return [
            "",
            theme.fg("warning", header),
            ...findingLines.map(line => "  " + theme.fg("muted", line)),
            ...nextMoveLines.map(line => "  " + theme.fg("text", line)),
            theme.fg("dim", "  /bro overthink for evidence"),
          ];
        },
      })
    : undefined);
}

export type RegisterOverthinkOptions = {
  loadGlobal?: () => Promise<OverthinkGlobal>;
  loadAutomaticChecks?: () => Promise<boolean>;
  gate?: OverthinkGate;
  promptOptions?: Omit<OverthinkPromptOptions, "preferences" | "sourceIndex">;
  timeoutMs?: number;
};

export function registerOverthink(pi: ExtensionAPI, options: RegisterOverthinkOptions = {}): {
  open(ctx: ExtensionCommandContext): Promise<void>;
  recheck(ctx: CheckContext): Promise<OverthinkNote>;
} {
  const loadGlobal: () => Promise<OverthinkGlobal> = options.loadGlobal ?? (options.loadAutomaticChecks
    ? async () => {
        const ok = await options.loadAutomaticChecks!();
        return { automatic: ok, savedAutomatic: ok, legacyEmptyOptOut: false };
      }
    : readGlobalOverthink);
  const gate = options.gate ?? PILOT_OVERTHINK_GATE;
  const promptOptions = options.promptOptions ?? {};
  const timeoutMs = options.timeoutMs ?? NOTE_TIMEOUT_MS;

  let active: AbortController | undefined;
  let checkingPosition: string | undefined;
  let generation = 0;
  let evidence: OverthinkRunEvidence | undefined;

  const invalidate = (_event: unknown, ctx: ExtensionContext) => {
    generation++;
    evidence = undefined;
    checkingPosition = undefined;
    active?.abort(); active = undefined;
    noteWidget(ctx);
  };

  pi.on("session_start", invalidate);
  pi.on("session_tree", invalidate);
  pi.on("agent_start", (_event, ctx) => {
    // A continuation or retry can begin a new agent loop before the overall
    // run settles. Cancel in-flight checks and clear any old preview, but keep
    // tool evidence until agent_settled decides whether the full run qualifies.
    generation++;
    checkingPosition = undefined;
    active?.abort(); active = undefined;
    noteWidget(ctx);
  });
  pi.on("session_shutdown", invalidate);

  type Trigger = { generation: number; sessionId: string; position?: string; toolResults?: number };

  const run = async (ctx: CheckContext, forced: boolean, trigger?: Trigger): Promise<OverthinkNote> => {
    if (!ctx.model) throw new Error("No active Pi model; Overthink cannot choose a different one.");
    const model = ctx.model;
    const name = model.provider + "/" + model.id;
    const marker = trigger?.generation ?? generation;
    const sessionId = trigger?.sessionId ?? ctx.sessionManager.getSessionId();
    const position = trigger?.position ?? overthinkContextPosition(ctx.sessionManager.getBranch());
    const stillCurrent = () => marker === generation &&
      sessionId === ctx.sessionManager.getSessionId() &&
      position === overthinkContextPosition(ctx.sessionManager.getBranch()) &&
      ctx.model?.provider === model.provider &&
      ctx.model?.id === model.id;
    if (!stillCurrent()) throw new Error("Session moved before check could start.");

    active?.abort();
    const controller = new AbortController();
    active = controller;
    checkingPosition = position;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const preferences = await readPreferences();
      if (timedOut) throw new Error("Check timed out.");
      if (controller.signal.aborted || !stillCurrent() || active !== controller) {
        throw new Error("Session changed; check cancelled.");
      }

      const projection = ctx.sessionManager.buildSessionProjection();
      const { messages, sources, sourceIndex } = buildOverthinkReviewContext(projection);
      if (!sources.length) {
        throw new Error(forced ? "Nothing in the current conversation to check." : "No conversation to check.");
      }

      const effort = pi.getThinkingLevel();
      const ask = {
        role: "user" as const,
        content: [{ type: "text" as const, text: overthinkPrompt({ ...promptOptions, preferences, sourceIndex }) }],
        timestamp: Date.now(),
      };
      const answer = await ctx.modelRegistry.streamSimple(
        model,
        normalizeContext({ messages: [...messages, ask] }),
        {
          reasoning: model.reasoning && effort !== "off" ? effort : undefined,
          maxTokens: 8192,
          sessionId: sessionId ?? undefined,
          signal: controller.signal,
        },
      ).result();
      if (timedOut) throw new Error("Check timed out.");
      if (controller.signal.aborted) throw new Error("Check cancelled.");
      if (!stillCurrent() || active !== controller) {
        throw new Error("Session or model changed; stale result discarded.");
      }
      if (answer.stopReason !== "stop") {
        const detail = typeof answer.errorMessage === "string" && answer.errorMessage.trim()
          ? ": " + answer.errorMessage.trim() : "";
        throw new Error("Model did not finish its check (" + answer.stopReason + detail + ").");
      }
      const rawText = answer.content.filter(part => part.type === "text").map(part => part.text).join("");
      const finding = parseOverthinkFinding(rawText, sources, { allowLabel: promptOptions.includeLabels ?? true });
      const text = finding ? formatOverthinkFinding(finding) : "";
      const usage = readOverthinkUsage(answer.usage);
      const note: OverthinkNote = {
        text,
        checkedAt: new Date().toISOString(),
        model: name,
        status: finding ? "finding" : "none",
        ...(position ? { sourcePosition: position } : {}),
        ...(usage ? { usage } : {}),
        ...(finding ? { finding } : {}),
        ...(trigger?.toolResults !== undefined ? { toolResults: trigger.toolResults } : {}),
      };
      saveOverthinkNote(pi, note);
      noteWidget(ctx, finding, position);
      return note;
    } catch (error) {
      const ownedAndCurrent = (!controller.signal.aborted || timedOut) && stillCurrent() && active === controller;
      if (ownedAndCurrent) {
        saveOverthinkFailure(pi, {
          checkedAt: new Date().toISOString(),
          model: name,
          error: timedOut ? "Check timed out." : errorMessage(error),
          ...(position ? { sourcePosition: position } : {}),
        });
        noteWidget(ctx);
      }
      throw timedOut ? new Error("Check timed out.") : error;
    } finally {
      clearTimeout(timer);
      if (active === controller) {
        active = undefined;
        checkingPosition = undefined;
      }
    }
  };

  pi.on("agent_end", (event, ctx) => {
    if (ctx.mode !== "tui") return;
    evidence = accumulateOverthinkEvidence(evidence, event);
  });

  // agent_end is not guaranteed to mean Pi has finished continuation, retry or
  // compaction. agent_settled is available in Pi >=1.3, our supported floor.
  pi.on("agent_settled", (event, ctx) => {
    const completed = evidence;
    evidence = undefined;
    if (ctx.mode !== "tui" || !ctx.model ||
        !overthinkReady(completed, event.aborted, ctx.hasPendingMessages(), gate)) return;
    // Capture BEFORE the asynchronous settings read. A new run, fork or
    // compaction must not turn an older settlement into a request for new work.
    const trigger: Trigger = {
      generation,
      sessionId: ctx.sessionManager.getSessionId(),
      position: overthinkContextPosition(ctx.sessionManager.getBranch()),
      toolResults: completed?.toolResults,
    };
    void (async () => {
      const global = await loadGlobal();
      if (trigger.generation !== generation ||
          trigger.sessionId !== ctx.sessionManager.getSessionId() ||
          trigger.position !== overthinkContextPosition(ctx.sessionManager.getBranch()) ||
          ctx.hasPendingMessages()) return;
      const session = resolveOverthinkSession(ctx.sessionManager.getBranch());
      if (!shouldRunAutomaticOverthink(global, session)) return;
      await run(ctx, false, trigger);
    })().catch(() => undefined); // Optional review must never fail the main task.
  });

  const open = async (ctx: ExtensionCommandContext): Promise<void> => {
    if (!hasBroCustomUi(ctx)) {
      ctx.ui.notify("Use /bro overthink in Pi's interactive UI.", "warning");
      return;
    }
    let globalAutomatic = false;
    try { globalAutomatic = (await loadGlobal()).automatic; }
    catch { globalAutomatic = false; }
    await openBroOverlay<void>(ctx, createOverthinkViewer(
      () => {
        const branch = ctx.sessionManager.getBranch();
        const position = overthinkContextPosition(branch);
        return {
          session: resolveOverthinkSession(branch),
          position,
          checking: Boolean(active && checkingPosition === position),
          globalAutomatic,
        };
      },
      () => run(ctx, true),
      () => allowBranchAutomaticChecks(pi),
    ));
  };

  return { open, recheck: (ctx: CheckContext) => run(ctx, true) };
}
