# Developing pi-bro

User documentation starts at the [docs home](README.md), with canonical
[commands](reference/commands.md), [settings](reference/settings.md),
[backend access](reference/data-and-permissions.md), and feature guides.
The [README](../README.md) is the short overview. This page is the short map for
changing the code. Read the code before trusting any plan in `docs/plans/`;
those are historical records.

## Files

Pi loads extension TypeScript directly from `src/` (no build step for Pi), while the standalone `agy-bro` CLI (`dist/`) and Antigravity plugin bundles (`plugins/antigravity/dist/{hook.js,mcp.js}`) are built via `npm run build:agy` (`tsc -p tsconfig.agy.json` + `esbuild`, invoked automatically by `prepack` and `npm test`):

- **`session-state.ts`** — restores private per-branch BTW, Grill and Simplify state from Pi custom session entries. Reads legacy Show entries into the unified Simplify result; new runs write only the unified snapshot. The same restore runs on `session_start` and `session_tree`; saved-entry fingerprints prevent redundant appends on unchanged reopen/close.
- **`bro.ts`** — the Pi extension entry point, `/bro` command routing and completion, session lifecycle wiring, and barrel re-exports.
- **`advisor.ts`**, **`advisor-core.ts`** — `bro_advisor` Pi tool registration (`advisor.ts`) and shared host-agnostic snapshot builder, steering loader, and consultation runner (`advisor-core.ts`).
- **`paths.ts`**, **`ui-host.ts`**, **`convert-llm.ts`**, **`backends/pi-helpers.ts`** — host-decoupled shared/state path resolution (`getSharedDir` vs `getStateDir`), standalone ANSI themes + OS/OSC52 clipboard fallback, pure `convertToLlm` port, and zero-SDK Pi selection helpers.
- **`overthink.ts`**, **`overthink-state.ts`**, **`overthink-viewer.ts`** — automatic same-model second look on settled Pi turns (`overthink.ts`), pure review/state helpers (`overthink-state.ts`), and shared modal viewer (`overthink-viewer.ts`). Never use Bro's separate SDK/CLI backend in Pi.
- **`antigravity/`** (`cli.ts`, `env-agy.ts`, `hook.ts`, `mcp.ts`, `overthink.ts`, `session-store.ts`, `transcript.ts`, `tui-host.ts`) and **`plugins/antigravity/`** — standalone `agy-bro` TUI CLI over `@earendil-works/pi-tui`, Antigravity `transcript_full.jsonl` adapter, private sidecar/live session store, and stdio MCP + hook plugin (`scripts/build-agy.mjs`, `tsconfig.agy.json`).
- **`architecture.ts`** — `/bro architecture` orchestration: staged project, explicit bundled skill, restricted source inspection using the existing review execution contract, guarded import and progress.
- **`resources/architecture-docs/`** — architecture-writing references, read-only inventory, offline graph renderer and output checker; packaged with Bro. The pipeline validates source/target hashes and restricts imported files to `docs/architecture/`. No persistent repo memory or new backend selection.
- **`doctor.ts`** — `/bro doctor` diagnostics, CLI version/auth probes, Agy model catalog/usage parsing, and `/bro config` modal launch wiring.
- **`show.ts`** — `/show` transcript capture, argument parsing, CSP-guarded HTML/Mermaid page generation, and model call. The vendored Mermaid bundle loads only when rendering diagrams and works offline.
- **`btw.ts`** — `/bro btw` side-conversation state, native continuation/reseed policy, and composer commands. **`composer-modal.ts`** is the shared Markdown reader and input used by BTW, Simplify, Grill Me, and Remember Me.
- **`elevate-engine.ts`** — independent discovery and rewrite prompts, strict discovery JSON parser, user selection and scope guards.
- **`elevate.ts`** — `/bro elevate` UI, draft capture, context filtering, backend calls, cancellation and copy-only handoff.
- **`simplify-engine.ts`**, **`simplify-ui.ts`** — source commands and the single-result explanation/diagram workflow. **`explain-modal.ts`** — explanation model call, shared result viewer for Doctor, Help and Architecture, and the preferences/advisor steering editors.
- **`review.ts`** — Guided Review schema/validation, atomic records, guide replacement and prompt construction.
- **`review-source.ts`** — explicit GitHub identity through `gh`, managed Git capture and protected blob evidence reads.
- **`review-ui.ts`** — acquisition, backend execution, streaming/cancellation, serialized saves, evidence hydration and host UI lifecycle.
- **`review-modal.ts`** — renderer, focus/navigation, discussion composer, paging/wheel and contextual controls. No Git/model execution.
- Current review scope and user behavior: [guided-review.md](features/guided-review.md). Historical plans are not implementation instructions.
- **`settings.ts`** — settings schema, validation, backend metadata table,
  selection policy, pure model/effort transitions, and settings/preferences file persistence.
- **`sources.ts`** — self-contained document text extraction (PDF, DOCX) and public webpage
  scraping with SSRF protection.
- **`config-ui.ts`** — the `/bro config` modal, settings items, the two-step
  backend→model pickers (with Agy families and the live Pi catalog), and async save queue.
- **`util.ts`** — shared leaf utility helpers (`isRecord`, `errorMessage`, `withDoctor`, etc.).
- **`backend.ts`** — the execution entry point for features and diagnostics. It validates
  requests, selects the adapter and deadline, and cancels and awaits active runs on shutdown.
- **`backends/`** — one adapter each for Agy, Claude Code, Codex and Pi. Each owns
  its invocation, progress protocol and continuation. `contract.ts` holds their shared request
  and outcome types; `cli-process.ts` owns CLI lifecycle, stdout framing and process-group cleanup.
  Feature behavior (retries, UI, settings) stays outside this layer.
- **`prompt.ts`** — pure prompt builders: explain modes, show, BTW (reader guidance, access mode, and reseeded history), and the
  advisor. Prompts are backend-neutral; backend differences belong in the adapters, not in prompt text.
- **`ui-capabilities.ts`** — environment UI capability probes (interactive TUI, virtual viewport, Desktop panels) and terminal mouse-reporting helpers.
- **`copy.ts`** — model-free last-assistant Markdown scratch editor. Preview and clipboard use the sole Pi Editor draft: original reply if unchanged, `Editor.getExpandedText()` if edited. Pi Editor normalizes tabs to spaces and CRLF to LF; a visible note discloses this when relevant. **`last-assistant.ts`** is the one untrimmed session-reply extractor used by Copy and Simplify.
- **`modal-kit.ts`** — shared overlay building blocks: the `Theme`/`TuiLike` types, the `BRO_OVERLAY` preset and `modalHeight`, `renderFrame`, `Scroller`, `delegateMouse`, the regular-mode mouse lease and `openBroOverlay`. See [Modals](#modals).
- **`dev/`** — manual review launcher and recorded #102 source fixture, not shipped or included in the normal typecheck. `review-live.ts` uses the production controller but omits preferences; use `bro.ts` for a production-equivalent journey. The JSON fixture is kept as historical acquisition/rendering source data, not an automated test or generated-answer substitute.

## Pi backend (in-process SDK)

`executePi` in `src/backends/pi.ts` runs a real `AgentSession` inside this process instead of
spawning a CLI. It is deliberately isolated from the host session:

- **Host-effective model bridge.** The host extension context exposes its `ModelRegistry`,
  not its owning `ModelRuntime`. The Pi SDK requires a runtime for a separate child session;
  Bro creates one with an inert in-memory credential store and no `models.json` file.
  Model lookup, auth preflight, provider headers and model streaming delegate to the
  **same host registry**. Bro never copies host keys or rebuilds provider definitions,
  so an edit to `models.json` cannot pair a stale endpoint with a newly read key.
  `setPiHostContext(ctx)` publishes that registry; feature commands and advisor do
  this before running. Tests exercise A+key A after a same-host file edit and B+key B
  after a fresh host. PiG-Agent owns model-source selection and installation.
- **Physical models only.** A `pi-virtual` model routes to another model at request time and cannot
  be driven standalone, so it is rejected before session construction. Stored values are
  `<provider>/<id>`, split on the FIRST `/` only (model IDs may contain slashes).
- **Single attempt.** `executePi` reads effective on-disk settings, respecting workspace trust
  (never trusting a review checkout), then seeds `SettingsManager.inMemory({ ...baseSettings,
  retry: { ...baseSettings.retry, enabled: false, provider: { ...baseSettings.retry?.provider,
  maxRetries: 0 } }, compaction: { ...baseSettings.compaction, enabled: false }, cacheWarming: "off" })`.
  The same `projectTrusted` decision is passed to both settings managers: the resource loader
  separately gates `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md` on that trust flag, even with
  `noContextFiles: true`. Review checkouts and host-untrusted workspaces cannot supply those prompts.
  The overrides survive `resourceLoader.reload()` and cannot write the user's settings. Disabling
  cache warming here also prevents a later paid prompt replay; `applyOverrides` cannot disable it
  because the SDK reads that setting directly from global settings.
- **Isolation.** `DefaultResourceLoader` with `noExtensions: true`,
  `disabledBuiltinExtensions: ["mcp", "codemode"]`, `noSkills`, `noPromptTemplates`, `noThemes`,
  `noContextFiles`. Tool allowlists are per capability (`piToolAllowlist`): explain/show/elevate
  and restricted btw get `noTools: "all"` with an empty list; review gets
  `read/grep/find/ls`; advisor and workspace-full btw get `read/bash/edit/write` with
  `bro_advisor`/`external_delegate`/`external_workflow`/`mcp__*` excluded.
- **Verification.** Success requires an observed `agent_end`, `willRetry === false`, and non-empty
  final assistant text. The final assistant message must not have an `error`, `aborted`, `length`,
  `pending`, `deferred`, or `toolUse` stop reason. Provider failures can surface as an error turn
  rather than an exception, so terminal events and messages are checked before reporting success.
- **Continuation.** btw uses `SessionManager.inMemory(cwd)`; the returned session id keys entries
  in a bounded in-process map (`rememberPiBtwSession`). Nothing is written under
  `~/.pi/agent/sessions`. A `/mode` change or a preferences change drops the continuation and
  reseeds, matching Agy.
- **Cancellation.** First stop cause (`cancelled` vs `timeout`) latches, `session.abort()` is
  called, and the subscription and session are always torn down in `finally`. Session construction
  and the model turn are both raced against that latch, so Bro returns at the deadline instead of
  waiting for an uncooperative provider, and late progress is suppressed. Aborting a run Bro has
  already returned from is cooperative: it asks the SDK to stop, and a provider or tool that never
  yields may keep working in the background after the outcome is decided.

## Official CLI subscription policy

The reusable [launcher contract](reference/settings.md#launcher-contract-for-cli-authentication)
is the authority for profile selectors, intent values, child-environment filtering
and ownership. Any launcher of the Pi-compatible extension can supply it; it is
not a PiG-specific API. `src/cli-auth.ts` owns this policy and the preflight shared
by the CLI adapters and Doctor. Keep account selection in the launcher
and login/refresh in the official CLI; do not duplicate this policy in features
or shell-specific branches.

For Codex, `login status` is insufficient: the active `model_provider`
can select a separate `env_key` API provider. Bro asks the official Codex
app-server for its effective `config/read` (including profile/working
directory). The official 0.165.0 app-server starts online model discovery
on boot, so the *inspection subprocess only* receives a disposable static
`model_catalog_json`, preventing catalog `GET` requests to the selected
model endpoint. Real `codex exec` does not receive this override. The
effective `model_provider: null` is Codex's normal built-in OpenAI default
and is accepted; explicit custom providers or endpoint redirects are not.
Codex strips project-local `model_provider` keys, so raw project TOML is
not an authority for determining the provider. Bro uses Codex's own merged
config, then pins that already-validated route for `codex exec`.
`/bro doctor` calls the same subscription check as execution.
No TOML parser, credential store, or account-management UI belongs in Bro.
The real Codex/local HTTP test uses dummy tokens and must observe **no**
request to a custom API provider. It cannot verify live account billing.

## Settings

Saved settings are version 2: a shared `default` selection plus optional
`overrides` for `explain`, `show`, `btw`, `advisor`, and `review`. Every selection is an
atomic `{ backend, model, effort }` — an override replaces the whole
selection, never merges fields, and stays pinned until reset to Default.
Backends are `agy`, `claude`, `codex`, and the in-process `pi`.
Legacy flat files (root `model`/`effort`, no backend) still parse and mean
Agy; reads never rewrite the file.

## Elevate architecture and invariants

- Human-initiated and pre-execution only. The main agent receives nothing until the user submits the rewritten request.
- The engine in `src/elevate-engine.ts` depends on no Pi API or model CLI. Discovery can produce zero findings; the user selects which ones can reach the rewrite. The model can still make mistakes; review its output.
- `src/elevate-engine.ts` captures uncapped current-branch user/assistant text by default; Full additionally allowlists tool calls and text results, never reasoning/images/provider metadata. Compose offers a visible context switch before any call. Changing modes clears discovery/approvals. Only explicit Retry following a recognized context-overload error progressively removes older history; objective and approvals are preserved.
- Each stage makes a fresh restricted backend call through `selectionForCapability(settings, "btw")`. Restrictions are backend-specific; see [data and permissions](reference/data-and-permissions.md#backends-access-and-retention).
- **One visible focus target.** Compose uses the shared body `Editor`; review owns a checklist cursor; every consequential action is a button rendered by `buttonLabels` from `modal-kit.ts`. `Tab`/`Shift+Tab` switch zones, arrows move within a zone, and `Enter` activates only the focused thing. In the checklist, Space or Enter toggles the highlighted finding; Tab moves to the action buttons. Buttons are packed by `wrapButtons` so a label is never split across lines.
- **Nothing is approved by default.** Findings start unticked so the user approves only what they read; the highlighted finding's full title, reason, expert action and assessment are reachable in scrollable detail below the pinned list. A rewrite with nothing ticked is refused with an explanation. A failed step retries that step with the same approvals.
- Elevate leaves the main Pi editor unchanged. Copy puts the revised request on the clipboard; users decide whether to paste or submit it.
- Compose reads the objective with `getExpandedText()`, never `getText()`: the `Editor` stores large pastes as `[paste #1 +N lines]` markers, and the marker must never be sent to the backend. When the `Editor` cannot render whole, the modal refuses to edit and says so rather than hiding the cursor.
- Automated unit tests: `test/elevate.test.ts`; the modal contract in `test/modal-contract.test.mjs` covers every Elevate stage. Qualify changed physical terminal/desktop behavior with the relevant checks in [TESTING.md](TESTING.md).

## Prompt size and recent context

Agy explain, Show, and BTW retain argv transport below 120,000 UTF-8 bytes.
Larger prompts use stdin NDJSON (Agy 1.1.15+), avoiding Linux's single-argument
limit; an unsupported CLI reports an upgrade hint without retrying another transport.
Show and BTW context budgets retain newest complete turns first, then newest
messages, then a JSON-quoted tail of an oversized final message. Truncation is
marked explicitly when messages or message text are removed within a turn.

## BTW continuation

BTW's active thread is bound to a backend and an access mode (conversation-only / full permission, toggled by `/mode`). Completed state is written to private Pi session entries and restored per branch; native backend continuation itself may need reseeding after restart.

- Claude and Codex resume the same native session across
  `/mode` switches (all run in the workspace).
- Agy conversation-only runs in a temporary directory and full permission in
  the workspace, so an access change drops the Agy conversation ID. The next
  turn starts a fresh native session reseeded with the main-session context
  and every earlier turn. Any thread with turns but no native ID reseeds the
  same way. Pi behaves like Agy here: its restricted mode has no tools at all
  while full access has workspace tools, so an access change drops its
  in-memory session too.
- Changing the BTW backend starts a fresh thread; IDs never cross backends.

## Modals

Bro's overlays share `src/modal-kit.ts` so they behave the same on every
supported Pi (1.3.0 and up) in regular and fullscreen mode. Pi clips an overlay
that is taller than its `maxHeight` from the bottom, and Pi 1.2 sends the wheel
only to `handleMouse` (a wheel left unhandled scrolls the chat behind).

- Mount with `openBroOverlay` (preset `BRO_OVERLAY`); pass `mouse: true` for a
  scrolling surface so regular-mode mouse reporting is turned on and always off again.
- Draw with `renderFrame` at `modalHeight(tui, BRO_OVERLAY, cap)`. It never returns
  more lines than that, and drops body rows before hints, notices and borders.
- Scroll with `Scroller`: keys, raw SGR wheel (Pi 0.84 and regular mode) and
  `handleMouse` (Pi 1.x) in one place.
- Write key hints as `Key action` joined by ` · ` (no colons), e.g.
  `↑/↓ scroll · C copy · Esc close`; notices go above the hints, never in front.
- Add a row to `test/modal-contract.test.mjs` for every new surface. It checks
  each surface against pi-tui's own overlay sizing at several terminal sizes.

Every Bro overlay uses the kit; the design and its reviews are in
[plans/modal-consistency.md](plans/modal-consistency.md). The Guided Review workspace
(`ReviewModal`) keeps its specialized full-width multi-pane layout and rounded corners;
acquisition uses `renderFrame` with `REVIEW_ACQUIRE_OVERLAY` (centered 70% width).

## Invariants

- Nothing Bro produces enters Pi's conversation or main-agent context, except
  an explicit user paste/submission and advisor tool results.
- Source text is quoted data; prompts forbid inventing facts, names, or
  relationships.
- No silent fallback between backends, models, or efforts; surface the
  backend's own error.
- Describe access truthfully per backend. A prompt instruction is not
  enforcement, and the advisor's "advise, don't edit" is behavioral.
- Cancellation or a host deadline never produces a late success.
  CLI-reported errors remain invocation failures; they are not inferred
  to be host timeouts by matching diagnostic text.
- Explain modes and Show are separate. `bro-preferences.md` is added to the
  explain, Show, BTW, and review prompts as a JSON-quoted section and never to the
  advisor. It shapes wording, tone, depth, and answer language and never
  overrides the source rules, Show's hard rules, or BTW access mode. The prompt
  builders in `prompt.ts` stay pure: blank preferences leave output unchanged,
  while nonblank preferences add a guarded block. Benchmark manifests freeze
  the measured prompts; unit tests do not freeze their wording.
- An explanation's mode and preferences tag belong to its result: **M** and
  **R** re-run with the mode and re-read preferences. Opening `/bro` restores the latest result with the original mode and preferences tag, without a backend call. Only `/bro mode` and `/bro config` write the
  saved mode. A result without a built-in mode (Show, Doctor) offers no **M**.
- A native BTW session remembers earlier prompts, so a change to preferences
  (like an Agy access change) drops it and reseeds a fresh one with the
  quoted thread.
- Guidance prompts such as BTW's describe the reader and the goal and trust
  the model with the form of the answer; prefer that to templates, hard caps,
  or required labels.

## Guided Review implementation rules

Normal journey: open PR → read/investigate → close. Automatic persistence supports this; Copy finding and regeneration are optional. Do not add a mandatory notes/approval/publication lifecycle.

- PR key is host/repository numeric identity/PR number, not head SHA. URL/number opening checks metadata, then restores an existing capture; picker resume does not fetch. Do not silently replace source with a newer revision.
- Capture resolves GitHub compare merge-base before depth-1 fetch, runs outside the active tree, pins merge-base/head Git objects and reads display evidence from blobs with `GIT_NO_REPLACE_OBJECTS=1`. Diff mapping fails visibly on inventory mismatch. Type-change adjacent sections remain grouped; binary/directory blobs are not displayed as text. Recovery directories are preserved rather than purged. No full-history fallback or lazy blob fetching; Claude and Pi get no Git/shell access, while Codex/Agy review gets sandboxed shell (see the review rule below). Fetch timeout 600 seconds, other commands 120 seconds.
- One current `guide` has app-generated topic/finding IDs. `replaceGuide` retains compact original context only for sent questions/nonempty drafts. Only the current schema is accepted; prototype guideVersions/missing-ui records fail unchanged. Development records were backed up/normalized once before removal.
- `ReviewView` holds destination, screen, row, drafts and offsets; optional return point/topic scope are validated convenience state. Back preserves the real origin. List rows are clamped after membership changes. Wheel scrolling does not alter keyboard focus or list selection.
- Controller debounce/serial write queue saves atomic snapshots; close aborts/awaits execution and flushes before exiting. Save failures retain the modal/in-memory work. Do not claim Saved on a failed write.
- `execute({feature:'review',access:'restricted',cwd:capturedCheckout,...})` runs on every backend but always without bypass flags. Claude uses strict file-only tools (`--restricted` Read/Grep/Glob, dontAsk, no MCP). Codex (`--sandbox read-only --ephemeral`) inspects the captured checkout under a read-only sandbox; Agy's `--sandbox` restricts terminal commands but still permits in-project writes. Both run shell commands, share `backendDeadlineMs` (610 s for review), and are disclosed through `reviewBackendNotice` in the UI and doctor. Displayed evidence comes from pinned Git blobs, not the working tree, so sandboxed writes cannot rewrite it. Review rejects native continuation and reconstructs context from records. It disables persistence where supported; it must not change BTW session semantics. No automatic paid retry/fallback.
- Shell-free means the backend has no shell tool (Claude and Pi review); it is not a claim about Codex/Agy. Never add a bypass flag to review. Captured text remains a prompt-injection/model-quality risk. Source ranges are validated, but inspected paths, conclusions, reported access errors and execution remain model-reported. Preserve the non-fatal advisory in doctor (no `✗`).
- Fresh guide calls omit prior guide/discussion; question calls include current guide, original target context and latest 12 relevant nonfailed turns. First 100,000 diff characters are seeded with disclosure. Preferences are included; main-session context is not.
- Copy delegates to Pi's clipboard helper and reports errors. It does not insert into the editor, mutate code or publish; clipboard retention is outside Bro.
- One active writer per target in-process; no cross-process locking/sync guarantee. Explicit deletion is user-triggered, confirmed, and protected by the controller's existing `activeReviews` lock. The Overview action settles outstanding saves before removing local data, then closes without re-saving. The shared resume/delete picker reads saved records; direct delete PR lookup is offline, and ambiguous numbers require a full URL. `deleteReview` validates the 64-hex ID and removes only matching JSON and captured source. Never delete data automatically.

## Lifecycle limits

Benchmark calls and usage preflight reuse the backend's bounded process lifecycle:
SIGTERM to the POSIX process group, SIGKILL after the grace period, then pipe
closure and bounded close-wait completion. Windows only guarantees direct-child
termination. Benchmark identity, reporting fields, and no-retry policy are unchanged.

On Pi's **graceful** `session_shutdown`, Bro aborts active backend executions
(including CLI preparation and in-process Pi calls), waits for their normal
bounded cleanup, then waits for Guided Review's existing
serialized save queue to flush before Pi invalidates the old session. Offline
tests exercise the registered shutdown handler and a real fake CLI process;
these do **not** certify OS-level kill, live providers or PiG host behavior.
Backend processes started outside this extension's session are not isolated by
an OS security boundary. In-process Pi model cancellation remains cooperative;
a provider that never yields may still work after Bro returns from abort.

An **abrupt** process exit, SIGKILL, machine crash or failed disk write cannot
be flushed. Backend review of shutdown/reload on physical Pi and PiG remains
open (#64), especially descendant behavior. The ordinary host-provided abort
signal and per-attempt deadline still apply. Do not present fake-CLI tests as
proof of real-provider permission enforcement or abrupt shutdown durability.

## Tests

Each retained test should detect a specific failure that a cheaper existing test would miss. Review its risk, distinct coverage, execution cost, and maintenance cost when touching it. Replace redundant render/text assertions with behavior checks; retain tests for trust boundaries, data loss, cancellation, state recovery, and public integration. Do not set test-count targets or build another test-review framework.

```sh
npm test                                   # typecheck, build:agy, docs:check, unit tests, smoke-test.sh
npm run build:agy                          # build dist/ (agy-bro CLI) and plugins/antigravity/dist/{hook,mcp}.js
npm run test:agy-artifact                  # offline tarball install without Pi SDK + standalone plugin probe
npm pack --dry-run                         # published file list
node .github/scripts/release-utils.mjs selftest
npm run benchmark:dry-run                  # manual live benchmark: see benchmark/README.md
```

Extension tests and helpers live in `test/`; benchmark tests stay in `benchmark/`. `npm test` discovers `*.test.ts` and `*.test.mjs` in both directories. Real-CLI and PiG qualification scripts under `test/qualification/` run only in their dedicated CI lanes. CI runs `npm test` on Node 22.19.0/Linux and Node 24/macOS with the normal locked dependencies, plus Node 24/Linux with Pi pinned to the supported 1.3.0 floor. The Linux floor run also runs `npm run test:agy-artifact`, checks release metadata, and checks synthetic benchmark regeneration; there is no second identical Pi-floor job.

Review tests: `review.test.ts` (capture/schema/prompts), `review-modal.test.mjs` (rendering, captured/unresolved evidence), `review-ux.test.mjs` (navigation and visible save recovery), `review-session.test.mjs` and `review-regeneration.test.mjs` (fake-CLI controller/save/recovery), `review-versions.test.mjs` (current schema and rejected prototype schemas), and `review-doctor.test.mjs` (review-only backend selection). Adapter tests keep BTW/native-session behavior separate from stateless review. Add regressions to the existing owner; do not create another generic harness.

`npm test` never calls a real model: `backend.test.ts`, `claude.test.ts`,
`codex.test.ts` runs fake CLIs; `settings.test.ts` and `prompt.test.ts` cover
pure helpers; `helpers.test.mjs` contains sequential modal/advisor checks and Pi SDK
integration checks formerly embedded in the shell suite. `test-build.mjs` isolates test files' scratch data, while Node loads the shipped TypeScript source directly with `--experimental-transform-types`. No test-file-specific compilation is needed.
`test/smoke-test.sh` drives Pi offline over RPC with a fake `agy`.
See [test-consolidation.md](test-consolidation.md) for the #74 coverage ledger,
throttle mutation check, and before/after timings.
The smoke suite isolates its temporary root, including generated diagrams. Backend tests
put fail-closed CLI stubs behind their explicit fakes so validation regressions cannot
reach installed model CLIs. `smoke-rpc.mjs` queues settings writes/copies alongside RPC
requests and applies them only after earlier requests are acknowledged; scenario ordering
does not depend on sleeps. `smoke-rpc.test.ts` checks this with a delayed fake host, and
`show-html.test.ts` checks generated HTML's restrictive content policy.

Config interactions are also exercised with a fake TUI/persistence harness, and
the Simplify modal's **M**/**R**/reopen flow runs through the real `/bro`
command against a fake `agy`; neither is live terminal verification. Use [TESTING.md](TESTING.md) for real
modal interaction, including the BTW composer.

## Releases

Changes to shipped runtime modules (`package.json#files` excluding docs),
`package.json`, or `package-lock.json` need a version bump and a matching
`CHANGELOG.md` section, or the `release:none` label. See the PR template and
`.github/workflows/`.
