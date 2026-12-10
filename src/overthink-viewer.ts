import { matchesKey, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import { modalHeight, renderFrame, Scroller, formatNotice, type Theme } from "./modal-kit.ts";
import {
  formatOverthinkEvidenceLine,
  overthinkIsStale,
  overthinkTurnState,
  type OverthinkFinding,
  type OverthinkNote,
  type OverthinkSession,
} from "./overthink-state.ts";
import { copyBroText } from "./ui-host.ts";
import type { BroMouseEvent } from "./ui-capabilities.ts";
import { errorMessage } from "./util.ts";

/** A reported zero may mean a miss OR a provider that does not support cache accounting. */
export function usageStatus(note: OverthinkNote | undefined): string[] {
  const u = note?.usage;
  if (!u) return ["Cost/usage: not reported by provider."];
  const totals = [
    u.input !== undefined ? "input " + u.input.toLocaleString("en-US") : undefined,
    u.cacheRead !== undefined ? "cache read " + u.cacheRead.toLocaleString("en-US") : undefined,
    u.cacheWrite !== undefined ? "cache write " + u.cacheWrite.toLocaleString("en-US") : undefined,
    u.output !== undefined ? "output " + u.output.toLocaleString("en-US") : undefined,
    u.reasoning !== undefined ? "reasoning " + u.reasoning.toLocaleString("en-US") : undefined,
  ].filter((value): value is string => value !== undefined);
  const cost = u.costTotal !== undefined ? " · est. cost $" + u.costTotal.toFixed(6) + " (Pi price table; not billed amount)" : "";
  return [
    "Provider-reported tokens: " + (totals.length ? totals.join(" · ") : "token counts unavailable") + cost,
    ...(u.cacheRead === 0 ? ["Cache read 0 can mean no hit or caching unsupported."] : []),
  ];
}

function shortDate(iso: string): string {
  return iso.slice(0, 16).replace("T", " ");
}

function renderFindingSection(
  add: (value: string, color?: "accent" | "muted") => void,
  finding: OverthinkFinding,
): void {
  add(finding.label ?? "Finding", "accent");
  add(finding.finding);
  add("");
  add("Next move", "accent");
  add(finding.nextMove);
  add("");
  add("Situation", "accent");
  add(finding.situation);
  add("");
  add("Evidence", "accent");
  for (const item of finding.evidence) {
    add("• " + formatOverthinkEvidenceLine(item));
  }
  add("");
  add("Why it matters", "accent");
  add(finding.whyItMatters);
}

function renderLegacyNote(
  add: (value: string, color?: "accent" | "muted") => void,
  note: OverthinkNote,
): void {
  if (note.assessment) {
    add("Earlier assessment (legacy)", "accent");
    add(note.assessment.summary);
    note.assessment.questions.forEach((question, i) => {
      add("");
      add((i + 1) + ". " + question, "muted");
      add(note.assessment!.answers[i] ?? "");
    });
  } else if (note.text) {
    add("Earlier assessment (legacy plain text)", "accent");
    note.text.split("\n").forEach(line => add(line));
  } else {
    add("Earlier assessment (legacy — nothing flagged). Ctrl+R checks this turn with the current reviewer.", "muted");
  }
}

function renderPreviousNote(
  add: (value: string, color?: "accent" | "muted") => void,
  note: OverthinkNote,
  position: string | undefined,
): void {
  const staleReason = overthinkIsStale(note, position)
    ? (note.sourcePosition ? "OUTDATED · earlier turn" : "source position not recorded")
    : "earlier check";
  add("");
  add("Earlier check (" + staleReason + " · " + shortDate(note.checkedAt) + " · " + note.model + ")", "muted");
  add("");
  if (note.finding) renderFindingSection(add, note.finding);
  else renderLegacyNote(add, note);
}

export type OverthinkViewerSnapshot = {
  session: OverthinkSession;
  position?: string;
  checking?: boolean;
  globalAutomatic?: boolean;
};

export function createOverthinkViewer(
  read: () => OverthinkViewerSnapshot,
  retry: () => Promise<OverthinkNote>,
  allowBranch?: () => void,
  options: { hostName?: string; configCommand?: string } = {},
) {
  const hostName = options.hostName ?? "Pi";
  const configCommand = options.configCommand ?? "/bro config";
  return (tui: TUI, theme: Theme, _keys: unknown, done: () => void): Component => {
    let help = false;
    let showUsage = false;
    let busy = false;
    let closed = false;
    let notice = "";
    const scroller = new Scroller(() => tui.requestRender());

    const copyTarget = (): { note?: OverthinkNote; earlier: boolean } => {
      const { session, position } = read();
      const turn = overthinkTurnState(session, position);
      if (turn.state === "finding" || turn.state === "none" || turn.state === "legacy") {
        return { note: turn.note, earlier: false };
      }
      return { note: turn.previousNote, earlier: true };
    };

    const copy = async () => {
      const { note, earlier } = copyTarget();
      if (!note?.text) { notice = formatNotice(theme, "Nothing to copy yet.", "warning"); tui.requestRender(); return; }
      try {
        await copyBroText(note.text);
        notice = formatNotice(theme, earlier ? "Earlier assessment copied." : "Assessment copied.", "success");
      }
      catch (error) { notice = formatNotice(theme, "Copy failed: " + errorMessage(error), "error"); }
      tui.requestRender();
    };

    const rerun = async () => {
      if (busy || closed) return;
      busy = true; notice = ""; tui.requestRender();
      try {
        const result = await retry();
        if (!closed) {
          scroller.toStart();
          notice = formatNotice(theme, result.finding ? "Check refreshed." : "Checked — nothing material to flag.", "success");
        }
      } catch (error) {
        if (!closed) notice = formatNotice(theme, "Check failed: " + errorMessage(error), "error");
      } finally { busy = false; if (!closed) tui.requestRender(); }
    };

    const allow = () => {
      const snapshot = read();
      if (!snapshot.session.branchOptOut || !allowBranch) return;
      allowBranch();
      notice = formatNotice(
        theme,
        snapshot.globalAutomatic
          ? "Automatic checks allowed on this branch."
          : `Allowed on this branch (enable global automatic checks in ${configCommand} to run automatically).`,
        "success",
      );
      tui.requestRender();
    };

    return {
      render(width: number) {
        const { session, position, checking, globalAutomatic } = read();
        const isChecking = busy || Boolean(checking);
        const turn = overthinkTurnState(session, position, isChecking ? position : undefined);
        const inner = Math.max(1, width - 2);
        const lines: string[] = [];
        const add = (value: string, color?: "accent" | "muted") => {
          const styled = color ? theme.fg(color, color === "accent" ? theme.bold(value) : value) : value;
          lines.push(...wrapTextWithAnsi(styled, inner));
        };

        if (help) {
          [
            `Overthink gives ${hostName}'s latest settled turn one private second look.`,
            ...(allowBranch
              ? [`Enable automatic checks in ${configCommand} → Features → Overthink. Notes stay out of ${hostName}'s conversation.`]
              : [`Notes stay out of ${hostName}'s conversation.`]),
            "",
            "Ctrl+R  Recheck the current turn now",
            ...(session.branchOptOut && allowBranch ? ["A       Allow automatic checks on this branch (clears legacy empty-list opt-out)"] : []),
            "U       Show or hide provider-reported token, cache and estimated-cost details",
            "?       Toggle help",
            "Ctrl+C  Copy the displayed finding as Markdown",
            "Esc     Close / back from help",
          ].forEach(value => add(value));
        } else {
          if (turn.state === "checking") {
            add("Checking the current turn…", "muted");
          } else if (turn.state === "failed") {
            add("Check failed · " + shortDate(turn.failure.checkedAt) + " · " + turn.failure.model, "muted");
          } else if (turn.state === "finding" || turn.state === "none") {
            add("Reviewed: current turn · " + shortDate(turn.note.checkedAt) + " · " + turn.note.model, "muted");
          } else if (turn.state === "legacy") {
            add("Earlier assessment (legacy) · " + shortDate(turn.note.checkedAt) + " · " + turn.note.model, "muted");
          } else {
            add("Not checked for this turn.", "muted");
          }

          if (session.branchOptOut && allowBranch) {
            add("");
            add(
              "Automatic checks are off on this branch (legacy empty question list). Press A to allow automatic checks on this branch." +
                (globalAutomatic ? "" : ` Global automatic checks are currently off in ${configCommand}.`),
              "muted",
            );
          }

          const usageNote = turn.state === "finding" || turn.state === "none" || turn.state === "legacy"
            ? turn.note : turn.previousNote;
          if (showUsage) {
            add("");
            add("Usage details", "accent");
            usageStatus(usageNote).forEach(value => add(value));
          }

          add("");
          if (turn.state === "checking") {
            add("Checking the current turn…");
            if (turn.previousNote) renderPreviousNote(add, turn.previousNote, position);
          } else if (turn.state === "failed") {
            add("Check failed", "accent");
            add(turn.failure.error);
            if (turn.previousNote) renderPreviousNote(add, turn.previousNote, position);
          } else if (turn.state === "finding") {
            renderFindingSection(add, turn.finding);
          } else if (turn.state === "none") {
            add("Checked — nothing material to flag.");
          } else if (turn.state === "legacy") {
            renderLegacyNote(add, turn.note);
          } else {
            add("Not checked for this turn. Ctrl+R checks now.");
            if (turn.previousNote) renderPreviousNote(add, turn.previousNote, position);
          }
        }

        const hints = "↑/↓ scroll · Ctrl+R recheck" +
          (session.branchOptOut && allowBranch ? " · A allow branch" : "") +
          " · U usage · ? help · Ctrl+C copy · Esc close";
        const hintRows = wrapTextWithAnsi(hints, inner).length;
        const noticeRows = notice ? Math.min(3, wrapTextWithAnsi(notice, inner).length) : 0;
        const cap = Math.max(8, lines.length + 5 + hintRows + noticeRows);
        return renderFrame(theme, width, modalHeight(tui, undefined, cap), {
          header: () => theme.fg("accent", theme.bold("Bro · Overthink")) +
            (isChecking ? " · checking" : "") +
            (scroller.indicator() ? " · " + scroller.indicator() : ""),
          body: (rows) => scroller.view(lines, rows),
          notice,
          hints,
          fill: false,
        });
      },
      invalidate() {},
      handleMouse(event: BroMouseEvent) {
        return scroller.handleMouse(event);
      },
      handleInput(data: string) {
        if (matchesKey(data, "escape")) {
          if (help) { help = false; scroller.toStart(); tui.requestRender(); }
          else { closed = true; done(); }
          return;
        }
        if (matchesKey(data, "?")) { help = !help; scroller.toStart(); tui.requestRender(); return; }
        if (matchesKey(data, "u") || matchesKey(data, "shift+u")) { showUsage = !showUsage; scroller.toStart(); tui.requestRender(); return; }
        if ((matchesKey(data, "a") || matchesKey(data, "shift+a")) && !help) { allow(); return; }
        if (matchesKey(data, "ctrl+r")) { void rerun(); return; }
        if (matchesKey(data, "ctrl+c")) { void copy(); return; }
        scroller.handleKey(data);
      },
    };
  };
}
