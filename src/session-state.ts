/** Private per-session Bro state. Custom entries are not sent to the main model or advisor. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { BtwThread } from "./btw.ts";
import type { GrillThread } from "./grill-engine.ts";
import { parseBroMode } from "./prompt.ts";
import { MAX_SHOW_TURNS_STORED, type ShowThread, type ShowView } from "./show.ts";
import type { SimplifyResult, SimplifyState } from "./simplify-ui.ts";
import { isRecord } from "./util.ts";

export const BTW_SESSION_ENTRY = "bro-btw-thread";
export const GRILL_SESSION_ENTRY = "bro-grill-thread";
export const SHOW_SESSION_ENTRY = "bro-show-thread";
export const SIMPLIFY_SESSION_ENTRY = "bro-simplify-state";
export const LAST_RESULT_SESSION_ENTRY = "bro-last-result";

/** Last on-branch snapshot per feature, used to avoid duplicate append-only writes.
 * A tree move rebuilds these signatures from its own branch, not the old one.
 */
export function privateSessionEntrySnapshots(branch: readonly SessionEntry[]): Map<string, string> {
  const snapshots = new Map<string, string>();
  restorePrivateBroState(branch, snapshots);
  return snapshots;
}

export type PrivateBroSessionState = {
  btw?: BtwThread;
  grill?: GrillThread;
  show?: ShowThread;
  simplify: SimplifyState;
};

const textTurns = (value: unknown): boolean =>
  Array.isArray(value) && value.every(turn =>
    isRecord(turn) && typeof turn.question === "string" && typeof turn.answer === "string");

function btwThread(value: unknown): BtwThread | undefined {
  if (!isRecord(value) || !textTurns(value.turns) || typeof value.full !== "boolean") return undefined;
  if (value.backend !== undefined && typeof value.backend !== "string") return undefined;
  return value as unknown as BtwThread;
}

function grillThread(value: unknown): GrillThread | undefined {
  if (!isRecord(value) || typeof value.topic !== "string" || !textTurns(value.turns) ||
      !["light", "balanced", "exhaustive"].includes(String(value.depth)) ||
      typeof value.fullAccess !== "boolean") return undefined;
  return value as unknown as GrillThread;
}

function showViews(value: unknown): ShowView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const views: ShowView[] = [];
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    if (item.kind !== "mermaid" && item.kind !== "svg" && item.kind !== "html") return undefined;
    if (typeof item.title !== "string" || typeof item.source !== "string") return undefined;
    views.push({ kind: item.kind, title: item.title, source: item.source });
  }
  return views;
}

function showThread(value: unknown): ShowThread | undefined {
  if (!isRecord(value) || !Array.isArray(value.turns)) return undefined;
  const turns = [];
  for (const turn of value.turns) {
    if (!isRecord(turn) || typeof turn.request !== "string" || typeof turn.summary !== "string") return undefined;
    if (!Array.isArray(turn.viewTitles) || !turn.viewTitles.every((title: unknown) => typeof title === "string")) return undefined;
    turns.push({ request: turn.request, summary: turn.summary, viewTitles: [...turn.viewTitles] });
  }
  const currentViews = showViews(value.currentViews);
  if (!currentViews) return undefined;
  const previousViews = value.previousViews === undefined ? undefined : showViews(value.previousViews);
  if (value.previousViews !== undefined && !previousViews) return undefined;
  let transcript: ShowThread["transcript"];
  if (value.transcript !== undefined) {
    if (!isRecord(value.transcript) || typeof value.transcript.text !== "string") return undefined;
    transcript = {
      text: value.transcript.text,
      ...(typeof value.transcript.label === "string" ? { label: value.transcript.label } : {}),
    };
  }
  return {
    ...(typeof value.sessionKey === "string" ? { sessionKey: value.sessionKey } : {}),
    ...(transcript ? { transcript } : {}),
    turns: turns.slice(-MAX_SHOW_TURNS_STORED),
    currentViews,
    ...(previousViews ? { previousViews } : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.preferences === "boolean" ? { preferences: value.preferences } : {}),
    ...(typeof value.draft === "string" ? { draft: value.draft } : {}),
  };
}

function isLegacyShowResult(value: unknown): boolean {
  return isRecord(value) && typeof value.showSteering === "string";
}

function simplifyResult(value: unknown): SimplifyResult | undefined {
  if (!isRecord(value) || typeof value.text !== "string" || !isRecord(value.source) || typeof value.source.text !== "string") return undefined;
  if (typeof value.showSteering === "string") return undefined;
  const mode = parseBroMode(value.mode);
  return {
    text: value.text,
    source: { text: value.source.text, ...(typeof value.source.label === "string" ? { label: value.source.label } : {}) },
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.preferences === "boolean" ? { preferences: value.preferences } : {}),
    ...(mode ? { mode } : {}),
  };
}

function simplifyState(value: unknown): SimplifyState {
  if (!isRecord(value)) return {};
  // Legacy Show-inside-Simplify entries are dropped explicitly while preserving any Simplify draft.
  if (isLegacyShowResult(value.result)) {
    return {
      ...(typeof value.draft === "string" ? { draft: value.draft } : {}),
    };
  }
  const result = simplifyResult(value.result);
  if (value.result !== undefined && !result) return {};
  return {
    ...(result ? { result } : {}),
    ...(value.view === "result" || value.view === "help" || value.view === "empty" ? { view: value.view } : {}),
    ...(typeof value.draft === "string" ? { draft: value.draft } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

/** Last matching entry on the active branch wins. A cleared state cannot resurrect. */
export function restorePrivateBroState(branch: readonly SessionEntry[], snapshots?: Map<string, string>): PrivateBroSessionState {
  const restored: PrivateBroSessionState = { simplify: {} };
  let hasSimplifySnapshot = false;
  for (const entry of branch) {
    if (entry.type !== "custom" || !isRecord(entry.data)) continue;
    const value = entry.data;
    switch (entry.customType) {
      case BTW_SESSION_ENTRY:
        restored.btw = btwThread(value.thread);
        snapshots?.set(entry.customType, JSON.stringify(value));
        break;
      case GRILL_SESSION_ENTRY:
        restored.grill = grillThread(value.thread);
        snapshots?.set(entry.customType, JSON.stringify(value));
        break;
      case SHOW_SESSION_ENTRY:
        restored.show = showThread(value.thread);
        snapshots?.set(entry.customType, JSON.stringify(value));
        break;
      case SIMPLIFY_SESSION_ENTRY:
        hasSimplifySnapshot = true;
        restored.simplify = simplifyState(value.state);
        snapshots?.set(entry.customType, JSON.stringify(value));
        break;
      case LAST_RESULT_SESSION_ENTRY: {
        // Legacy Show entries (carrying `steering`) are explicitly dropped; they never overwrite Simplify.
        if (typeof value.steering === "string") break;
        if (hasSimplifySnapshot && !restored.simplify.result) break;
        const result = simplifyResult(value.result);
        if (result && JSON.stringify(result) !== JSON.stringify(restored.simplify.result)) {
          restored.simplify = { result, view: "result", draft: restored.simplify.draft };
          snapshots?.delete(SIMPLIFY_SESSION_ENTRY);
        }
        break;
      }
    }
  }
  return restored;
}
