# Changelog

All notable changes to pi-bro are documented here.

## [0.43.0] - 2026-12-10

### Removed

- Removed the Antigravity (`agy-bro`) standalone CLI, bundled Antigravity plugin (`plugins/antigravity/`), build/artifact scripts, and Antigravity integration docs (reverts #216).

## [0.42.0] - 2026-12-10

### Highlights

- Added `agy-bro`, a standalone terminal TUI CLI for Google Antigravity (`agy` CLI) supporting `simplify`, `show`, `elevate`, `remember-me`, `overthink`, `config`, `doctor`, `preferences`, `advisor-steer`, `mode`, `sessions`, `install`, and `uninstall` without requiring Pi to be installed.
- Added the bundled Antigravity plugin (`plugins/antigravity/`, installed via `agy-bro install`) exposing read-only `about_user` personal memories and `bro_advisor` independent second opinions over stdio MCP with lifecycle hooks and `BRO_INTERNAL_CHILD=1` recursion isolation.
- Decoupled Bro's shared storage/UI paths so personal memories, response preferences, and durable advisor steering are shared under `~/.pi/agent/` while Antigravity settings and private session sidecars stay isolated under `~/.pi/agent/bro-agy/`.

### Added

- Standalone Antigravity runtime, `transcript_full.jsonl` adapter, private session sidecar store, `TuiAltScreen` modal host, self-contained `hook.js` / `mcp.js` plugin bundles, and offline artifact verification (`npm run build:agy`, `npm run test:agy-artifact`).
- [Antigravity guide](https://github.com/tranhoangnguyen03/pi-bro/blob/main/docs/antigravity.md) documenting installation, MCP tool boundaries, CLI commands, and storage isolation.

### Changed

- Marked `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `typebox` as optional peer dependencies while keeping `@earendil-works/pi-tui` required so `npm install -g pi-bro` runs `agy-bro` standalone cleanly.
- Updated `cleanChildEnv` to strip Orca/Antigravity session/IPC variables and set `BRO_INTERNAL_CHILD=1` while preserving user CLI config/auth environment overrides.

## [0.41.2] - 2026-12-03

### Changed

- Improved `bro_advisor` latency and decision focus: placed the executor's question and a verdict-first output contract (**Proceed** / **Change course** / **Check first**) ahead of the context snapshot, and bounded oversized snapshots deterministically at 120,000 characters (leaving smaller sessions unchanged, compacting older large tool outputs first, and reporting any compaction or omissions honestly).
- Cached successful Claude/Codex CLI subscription preflight checks in memory for 10 minutes per non-secret profile/executable/cwd key (eliminating redundant cold `codex login status` + `app-server` spawns on repeat consultations while keeping `/bro doctor` live and evicting on classified auth/subscription failures).
- Recorded `bro_advisor` phase timings (`snapshotMs`, `preflightMs`, `preflightCached`, `firstActivityMs`, and tool-entry `durationMs`) in `AdvisorToolDetails`.

## [0.41.1] - 2026-12-03

### Fixed

- Surface Agy's reported `result.error` detail on non-success explain/show/review and BTW streaming results instead of swallowing it behind a generic `"Agy did not complete the explanation successfully."` error.

## [0.41.0] - 2026-12-01

### Changed

- Promoted `/bro show` to a top-level, conversation-text-only interactive visual explainer with its own `ComposerModal` workflow (`src/show-ui.ts`), private session thread persistence (`bro-show-thread`), and iterative follow-up refinement (`/open` or **Ctrl+O**, `/refresh`, `/retry`, `/copy`, `/clear`, `/help`, with no bare single-letter shortcuts on the free-text composer).
- Replaced the legacy terminal-first Show prompt and sequence-only Mermaid gate with a browser-first multi-view visual explainer supporting any Mermaid diagram type, inline SVG, and self-contained HTML/CSS alongside a concise terminal summary.
- Built a Bro-owned offline interactive HTML viewer with view tabs, pan/zoom, light/dark theme switching, SVG copy/export, broken-Mermaid fallback, strict hashed-script CSP, safe JSON embedding (`<script type="application/json" id="bro-views">`), empty-`sandbox` `<iframe srcdoc>` isolation for HTML/SVG views, and session-scoped stable HTML paths (`bro-show-<session>.html`).
- Decoupled Show from `/bro simplify` (pointing `/bro simplify show` and `/show` inside Simplify to `/bro show`) and safely dropped legacy `showSteering` results on restore while preserving Simplify drafts.

## [0.40.3] - 2026-11-29

### Fixed

- `/bro simplify` now immediately acknowledges submitted commands, retries, and mode switches with an in-body working view (`▸ Running …`, 1Hz spinner, and live phase) before streamed output arrives, without polluting saved or copied answer text.
- Shared `ComposerModal` chrome (Simplify, BTW, Grill Me, Remember Me) now highlights active runs with an accented 1Hz `Working` header indicator, `Running… (Esc to cancel)` composer label, and accented progress hints.

## [0.40.2] - 2026-11-29

### Changed

- Revised user-facing frontdoors across `README.md`, `package.json`, `docs/README.md`, `docs/getting-started.md`, and `docs/feature-map.md` around three flagship workflows (Simplify & Show, BTW & Grill Me, Overthink & Advisor), with a higher-signal first-run example and npm-safe documentation links.
- Aligned `/bro` slash-command description, featured command ordering, and `/bro help` (including Remember Me) with the same structure.
- Refreshed `docs/images/social-preview.png`, `docs/images/bro-demo.gif`, and `docs/tapes/demo.tape` to reflect current Pi and Bro modals.

## [0.40.1] - 2026-11-29

### Fixed

- `/bro doctor` now accepts custom Agy models absent from `agy models` (such as Neon or Carbon) with an informational note instead of failing them as unavailable, while continuing to fail unsupported efforts on cataloged models.
- `/bro doctor` now reports Codex's live `models_cache.json` catalog status when Codex is in use, and updates the Preferences summary to list all features that use `bro-preferences.md`.

## [0.40.0] - 2026-11-29

### Highlights

- Agy model discovery now groups any model name returned by `agy models` dynamically across `low`, `medium`, `high`, `xhigh`, and `max` efforts, and adds an **Agy · custom model ID…** fallback in `/bro config`.
- Codex model discovery now loads live choices from `$CODEX_HOME/models_cache.json` (default `~/.codex/models_cache.json`, omitting hidden entries) instead of hard-coded model names, adds `max` effort support, and keeps **Codex · custom model ID…** as fallback.

### Breaking

- Removed Grok and Muse backend support (`src/backends/grok.ts`, `src/backends/muse.ts`). Supported backends are now **Agy, Claude, Codex, and Pi**. If an existing `bro-settings.json` still references `grok` or `muse`, execution fails clearly while `/bro config` recovers in memory so you can pick a replacement backend and save.

## [0.39.0] - 2026-11-28

### Highlights

- Overthink now delivers one actionable private second look (or silence) per normally settled turn, sharing the exact finding and next move between the above-input preview and `/bro overthink`.
- Full `/bro overthink` view shows Situation, `[#n]`-resolved Evidence (explicitly tagging compacted/branch summaries and tool results), and Why it matters, while keeping the projected conversation prefix untouched for provider pairing and prompt-cache reuse.
- Keeps five distinct turn states (**Not checked**, **Checking**, **Checked — nothing material to flag**, **Check failed**, **Finding**) and raises the Overthink `maxTokens` budget to `8192` so reasoning models do not truncate before replying.

### Breaking

- Removed editable Overthink question lists (`Ctrl+E` and `/bro config` → Default questions) and forced four-question answers. Legacy global and per-branch empty question lists stay opted out without rewriting saved files or notes until explicitly re-enabled (global toggle in `/bro config`; press `A` in `/bro overthink` to allow an opted-out branch). Historical notes remain readable as legacy assessments.

## [0.38.1] - 2026-11-24

### Maintenance

- Split Bro's six backends into separate adapters while keeping commands, settings, and execution behavior unchanged.

## [0.38.0] - 2026-11-24

### Highlights

- Use one Simplify window to read a plain-language explanation or draw recent conversation turns with `/show`. `/bro` reopens the latest result without calling a model.
- Retry or copy either result from the same window. Browser diagrams can be rebuilt from the saved result without another model call.

### Breaking

- Use `/bro simplify show|text|file|url …` in place of `/bro show|text|file|url …`, and `/bro simplify latest` in place of `/bro text` without arguments. Those direct commands also work headless.
- Use `/bro` or `/bro simplify` instead of `/bro open`. Pick an explicit source command instead of passing a path, URL, or text directly to `/bro`. Retired shortcuts give migration instructions and do not call a model.

## [0.37.1] - 2026-11-24

### Improved

- New Bro settings use the active physical Pi model when one is selected, with no extra CLI required. Existing settings and the initial `PI_BRO_MODEL` Agy override are unchanged.
- Overthink makes automatic checks only after explicit opt-in. Previously saved on/off choices, questions, notes and manual checks are unchanged.
- Publish the feature map, group feature guides under `docs/features/`, and keep pointers at the old paths. Check links in both the source docs and the npm package.
- Discover offline tests automatically; keep real-CLI and PiG qualification in their separate CI lanes. Update Doctor's Advisor compatibility to Pi 1.3.0.

## [0.37.0] - 2026-11-18

### Highlights

- Open `/bro` or `/bro simplify` to read the saved explanation, or help if none exists, without a model call, starting at the top of the view.
- Press Esc from Simplify help to return to the saved explanation without losing your unfinished input.
- Explain supported local documents outside the workspace using relative paths, absolute paths or symlinks.

### Breaking

- Bare `/bro` no longer generates an explanation of the latest assistant reply. Open `/bro`, then run `/simplify` inside, or use `/bro text` without text to generate it directly. Headless callers must use `/bro text` instead of `/bro`.
- Replaced the exported `isWorkspaceFile` helper with `isDocumentFile`.

## [0.36.3] - 2026-11-10

### Improved

- Add simple, live elapsed-time hints for Grill Me interviews and decision briefs, Remember Me proposal drafting, Elevate discovery and rewrites, and Simplify/Show. The shared result modal also shows time for other long-running tasks.
- Status distinguishes preparation, waiting and receiving output when known. It never guesses completion or displays hidden reasoning or raw tool output.
- Stop status timers on completion and cancellation; do not store progress with replies, saved memories, or clipboard output. Add quiet-backend, cleanup and constrained-terminal regression coverage.

## [0.36.2] - 2026-11-10

### Improved

- `/bro btw` shows a live phase and elapsed time in its modal while a side question is running, including before the backend begins streaming text.
- When a backend reports tool use, BTW shows the last tool name/type without exposing commands, tool output or hidden reasoning. A quiet backend still updates the elapsed time every second.
- Progress hints stay out of saved threads and copies and clear on completion, errors and cancellation. Added offline UI/protocol checks.

## [0.36.1] - 2026-11-09

### Fixed

- Make the Pi child use the same host-effective registry for model metadata, provider authentication, endpoint and streaming. Do not pair a stale host endpoint with a credential reread from an edited models.json. A same-host edit keeps A+key A; a new host uses B+key B.
- Give host-supplied model scopes priority over disk patterns in the picker; keep an empty resolved host scope empty, reject unavailable scoped models and avoid diagnostics calculated from a different source. An SDK empty scope with no file patterns cannot reveal an unmatched CLI flag until the host exposes scope provenance.
- Allow PiG-Agent to select each official Claude Code or Codex CLI subscription through existing `CLAUDE_CONFIG_DIR`/`CODEX_HOME`; filter conflicting API credentials in that child alone, check the reported login method before execution, and keep the normal parent account untouched. No new account store.
- Add profile-routing, no-API-fallback, host-model, and two-home memory fixtures while retaining the newer real-host cleanup and session-restore behavior from 0.32–0.36.

- For explicit Codex subscription access, inspect the official effective provider config. Accept Codex 0.165.0's implicit OpenAI default (`model_provider: null`), preserve its profile/project precedence, and reject custom API-key providers or endpoint redirects. The inspection app-server gets a temporary local model catalog to avoid startup network discovery; the actual Codex request does not. Doctor runs the same checks and cannot certify a rejected setup.
- Publish the PiG shell qualification report in the npm package; CI checks `npm pack --dry-run` contents. Replace obsolete development docs about rebuilding host model/auth catalogs.

### Qualification

- Reconciled against pi-bro 0.36.0. Fixture success is not proof of PiG-Agent 0.5.3 interactive TUI or live account use. See `docs/piG-agent-shell-qualification.md`.

## [0.36.0] - 2026-11-09

### Added

- `/bro copy` opens the last completed assistant reply as raw editable Markdown, with Ctrl+D Preview and Ctrl+C clipboard copy, without model calls or saved drafts.
- Unedited copies preserve source text exactly. Edited copies use Pi Editor's text, with notice for normalized tabs and CRLF.
- Copy and Simplify now share the same completed-reply extractor, keeping Simplify's trim.
- Copy source, editor, clipboard, and modal regression tests; live Pi terminal/clipboard qualification remains open.

## [0.35.1] - 2026-11-09

### Highlights

- Overthink assessments now hard-code plain, everyday words for a tired reader alongside the 2–3-sentence summary and 1–2-sentence per-question limits, preventing dense jargon compression.
- Saved `bro-preferences.md` preferences now layer on top of Overthink to adjust tone or override the default answer language for prose, while keeping `NONE`, JSON keys (`summary`, `answers`), code, commands, paths, names, numbers, and sentence limits intact.
- Unified `preferencesFile()` path resolution across reads, saves, deletes, and help display.

## [0.35.0] - 2026-11-08

### Changed

- Overthink factory list now has four focused questions (Direction, Evidence, Risks, Next move), replacing seven overlapping questions. Existing saved global/session lists are unchanged until reset.
- Structured checks return a short summary and a concise answer for **each configured question**, or `NONE` when nothing material needs attention. The strict materiality filter is inspired by Heads-up. One active Pi model call still covers all questions.
- Overthink's modal now shows readable summary/question sections, a compact timestamp/model/status line and on-demand **U** token/cache/cost details, with content-sized rendering and scrolling. Old plain-text notes remain viewable; question snapshots remain tied to the assessment.
- Global and session question editors now use **Ctrl+↑/↓** to reorder, not Alt/Option. All other editor controls and privacy boundaries remain unchanged.

## [0.34.0] - 2026-11-07

### Added

- Guided Review can delete a saved PR review, its notes and captured source through a confirmed picker, offline PR target, or Overview action.
- Deletion by PR target uses local records instead of GitHub; ambiguous bare PR numbers require a full URL. Resume and delete share the same picker and preserve saved titles.
- Active in-process reviews block command deletion. Overview deletion holds the active lock, settles pending saves and cannot recreate the record on teardown. The storage helper validates review IDs and leaves sibling reviews and Pi settings untouched.
- Offline storage and picker tests plus a manual test journey for confirmation, active writers and cleanup.
- No automatic cleanup, new storage engine, live backend call or GitHub mutation.

## [0.33.0] - 2026-11-07

### Highlights

- Feature discovery now starts from four human needs: understand what exists, explore what could exist, assess existing work, and guide the agent.
- BTW and Grill Me use clipboard-only manual handoff. The old Insert commands no longer modify the main Pi editor; they point users to Copy instead.
- Elevate copies the revised assignment without replacing the unsent main-editor draft. Obsolete insertion code and its tests are removed.
- Built-in help, command completion, feature guides and developer checks align around common interaction meanings while retaining each feature's special actions.
- The read-only `about_user` agent tool and `bro_advisor` tool are unchanged. Session recovery, Guided Review lifecycle, and Overthink/Architecture PRs remain separate work.

## [0.32.0] - 2026-11-07

### Highlights

- BTW and Grill Me preserve completed private discussions, access choices and drafts across ordinary Pi reload/restart/resume through non-model-facing custom session entries.
- Simplify restores its most recent source and explanation; Show restores the last rendered result and focus. Cleared state stays cleared.
- Session branches inherit their prior private state but later edits remain separate. No global user memory database or automatic context injection.
- Added session restore validation and test coverage. Recovery still depends on Pi saving its session entries; abrupt host crashes during an active call are not guaranteed.

## [0.31.0] - 2026-11-07

### Added

- Automatic Overthink second-look notes after fully settled substantive Pi work (after retry, compaction and queued continuations), using the active model, thinking level and current session projection to allow prompt-cache reuse.
- `/bro overthink` private notes viewer with force retry, help, copy and session-question editing.
- Session-position markers label older notes OUTDATED after later work or branch movement; a generation check prevents a stale automatic-settings read from scheduling a check for newer work.
- One editable question-list UI for global defaults (`/bro config → Features → Overthink`) and independent per-session question snapshots. Reset global to factory and session to global; store latest notes as session-only custom entries.

### Limits

- Same-model criticism is not an independent review. Automatic checks start on; Features → Overthink can turn them off while keeping manual retry. Usage and cost are shown only when reported by the provider; high-effort reasoning can still be expensive. The second request retains Pi's context, which may include tool descriptions, but does not execute tools. Actual cache reuse and billable savings require live verification. Full TUI and PiG qualification still require real sessions.

## [0.30.0] - 2026-11-06

### Added

- `/bro architecture [focus]` inspects the current project and creates or updates `docs/architecture/` with evidence-linked Markdown, an editable graph and a standalone offline HTML viewer.
- Bundled project-specific writing guidance and deterministic inventory, graph rendering, link checks, and guarded output import.
- Focused tests for creation, update, model-output validation and concurrent source/document changes.

### Behavior and limits

- Uses the selected BTW backend/model with Guided Review's restricted inspection path on a temporary project copy; existing Bro commands and model settings are unchanged.
- Only checked architecture docs are imported; no Git commit, live source edit, persistent memory, or automatic architecture chat.
- Large/binary/sensitive files can be omitted; doc accuracy remains model-dependent and human review is important.

## [0.29.0] - 2026-11-05

### Highlights

- The default Bro completion menu shows eight capability-level actions while preserving all explicit command routes.
- `/bro config` now offers Global (default, Preferences and on-demand Doctor) and Features navigation.
- Feature pages reuse the existing model pickers and save logic; Elevate, Grill Me and Remember Me display inherited BTW settings without new overrides.

## [0.28.0] - 2026-11-05

### Highlights

- Simplify gains a source-focused modal with internal /simplify, /text, /file, /url, /copy, /clear and /help commands.
- Bare /bro captures a fresh latest assistant response; /bro simplify reopens the last Simplify view without a new model call.
- M changes explanation mode for that source without rewriting the saved default; R retries the same source.
- Existing explicit top-level source forms and backend selection remain compatible.


## [0.27.0] - 2026-10-30

### Highlights

- `/bro remember-me` helps you write and explicitly approve personal memory entries with a short, scan-friendly statement and expandable context.
- `about_user` lets the main Pi agent read an overview, find memories by topic, and unfold selected entries without extra model calls.
- Memory-writing guidance preserves conditions, scope, source, exceptions, user attribution and unresolved conflicts across short and expanded views.

### Added

- Private Remember Me modal: `/save`, `/list`, `/expand`, `/edit`, `/delete`, `/new`, `/help`.
- Versioned local store with stable IDs, validated entries, bounded file size, revision checks and atomic writes.
- Focused tests and `docs/remember-me.md`.

### Limits

- Automatic semantic conflict detection depends on model judgment and is not exhaustive.
- External CLI agents do not receive the main Pi `about_user` tool automatically.
- The old `/bro preferences` file remains separate until a reviewed migration; no automatic import occurs.


## [0.26.0] - 2026-10-20

### Highlights

- Run any Bro feature on **Pi itself**: a new `pi` backend drives an in-process Pi SDK session with your own Pi models and credentials. No extra CLI to install.
- `/bro config` is now two steps: pick the backend, then its model. Esc steps back without saving.
- Pi is the safest review option alongside Claude and Muse: Guided Review gets file-only tools and no shell.

### Breaking

- **pi-bro now requires Pi `>=1.3.0`** (previously `>=0.84.2`). The Pi backend is built on SDK APIs introduced after 0.84.2 — `SettingsManager.getSettings()`, `ModelRuntime.getAllModels()` and seeded `SessionManager.inMemory(cwd, { id }, entries)` (1.0.0), and the `disabledBuiltinExtensions` resource-loader option (1.1.0) — so an older host cannot load the extension at all. Update Pi before upgrading pi-bro; the five CLI backends need no other change. `pi-floor` in CI now pins 1.3.0, the oldest supported version.

### Added

- New `pi` backend for `explain`, `show`, `elevate`, `btw` (restricted and full), `advisor`, and Guided Review. It runs `createAgentSession` inside this process, uses your Pi model registry and configured credentials, and needs no CLI.
- `/bro config` two-step picker: step 1 chooses the backend (Default for capability overrides, Agy, Claude, Grok, Codex, Muse, Pi), step 2 chooses that backend's model. Esc in step 2 returns to step 1 without saving; a selection only saves on a complete model pick. The Agy family list and the Pi catalog load independently, so `/bro config` works when Agy is offline.
- Pi model choices come from your configured scoped models (`enabledModels`), falling back to every model with configured credentials. Virtual (`pi-virtual`) models are filtered out and cannot be selected.
- A `/bro doctor` Pi section that checks the selected physical model, its auth and scope membership, the effective effort, and the curated tool set for each capability, all without a CLI spawn or a live model turn.

### Changed

- Guided Review accepts `pi` as a file-only backend (read/grep/find/ls, no shell) alongside Claude and Muse, and no longer treats it as a shell-capable sandbox. Its session also ignores the captured checkout's `.pi/settings.json`, `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md`, so a PR cannot steer settings or inject system instructions for the review. Host-untrusted workspaces get the same protection.
- Pi `btw` keeps its side session in memory only (nothing written under `~/.pi/agent/sessions`), resumes it within the same mode and preferences, and drops it on a `/mode` switch or preferences change, matching Agy. An expired or evicted side conversation now fails loudly instead of silently restarting without its history.
- Settings version 2 accepts `"backend": "pi"` with a `"<provider>/<id>"` model (split on the first `/` only). A malformed custom model ID is reported in the field instead of throwing out of `/bro config`.
- Pi model choices come from your configured scoped models (`enabledModels`), falling back to every model with configured credentials. The catalog now includes models authenticated by runtime keys, so the picker offers everything a run can actually use. Virtual (`pi-virtual`) models are filtered out and cannot be selected.
- Pi `btw` and `advisor` runs are raced against the deadline and cancellation latch, so an uncooperative provider can no longer hold the caller or start a model request after its deadline.
- `/bro doctor` now computes and reports the effective Pi reasoning effort (`requested → effective` only when they differ) instead of claiming a clamp it never checked, and describes both BTW access modes. Scoped-model `:thinking` suffixes are honoured when the Bro effort is `default`.
- Docs, README, and `/bro help` document the Pi backend and the two-step picker.

## [0.25.1] - 2026-10-19

### Highlights

- `bro_advisor` answers faster: it relies on the session snapshot (including tool calls and outputs) first, and only reads files or runs commands when needed.
- `bro_advisor` no longer automatically restarts failed consultations up to three times with 5s and 10s waits; it runs once and reports any failure immediately.

### Changed

- `buildAdvisorPrompt` and the `bro_advisor` tool description now instruct the advisor to use the captured session snapshot first and inspect the workspace only when something needed is missing or a key claim is in doubt, instead of requiring a fresh workspace investigation before advising.
- `runAdvisor` (formerly `runAdvisorWithRetries`) runs a single consultation attempt and surfaces any backend failure, timeout, or cancellation immediately without 5-second and 10-second full-restart retries.

## [0.25.0] - 2026-10-19

### Highlights

- Improve a request before you send it: `/bro elevate <request>`, or **Ctrl+Shift+E** on an unsent draft, suggests up to five things an expert would check that you may have missed.
- Pick the suggestions you want, and Bro rewrites your request using only those. Nothing is ticked for you, and Bro does not do the task itself.
- Write or paste a **multi-line** objective: the request field grows like Bro's other editors instead of flattening it onto one line.
- Insert the rewrite into Pi's editor with one button, or copy it. Nothing goes to the main agent until you press Enter.
- Find what you need faster: the docs are split into a getting-started page, feature guides, a settings and commands reference, and examples.

### Added

- `/bro elevate [request]` and the **Ctrl+Shift+E** shortcut open Bro Elevate in a Bro modal: write the objective, review findings, then insert or copy. An explicit request takes priority over the editor draft; with neither, the modal asks for one. Discovery returns up to five findings, none selected at first. Pick them with **Space** on the highlighted row (**↑**/**↓** move, `Tab` reaches the buttons), then **Enter** rewrites using only the selected findings. **Nothing is selected for you and every action is a labelled button**, so a stray keypress cannot toggle a finding, trigger a rewrite, or replace your editor text. Some terminals don't send Ctrl+Shift+E; use the command instead.
- Insertion never sends anything. Choose **[Insert into editor]** in the terminal, which replaces the editor only when Elevate was opened on that draft and it is still unchanged; if you passed an explicit request, the editor must be empty. In Pi Desktop it inserts only into an empty editor. Otherwise use **[Copy]**.
- The objective is a multi-line editor: `Enter` adds a line and **Ctrl+S** (or `Ctrl+Enter` where the terminal delivers it) starts discovery. **Ctrl+C** copies your objective or the rewritten request whenever there is one, and on a terminal too short for the editor the modal asks for a bigger one rather than letting you type blind.
- Elevate uses the btw backend, model and effort from `/bro config`; there is no separate Elevate setting. It sends the request, uncapped current-branch user/assistant text by default, saved preferences and approved findings. A visible **Context: Messages / Full** switch adds tool-call arguments and text results in Full mode; both exclude hidden reasoning and image binaries. Compose opens before any call, and changing mode resets discovery without sending. Explicit Retry after a recognized context-overload error progressively removes older history, visibly marks reduced context and preserves the objective and approvals; other failures do not trim history. Each step is a fresh call; selections are kept in memory only and cleared on close. Findings are model suggestions, not checked facts. **Retry** repeats the step that failed, so a failed rewrite keeps the findings you approved instead of re-running discovery. See [docs/elevate.md](docs/elevate.md).
- `/bro help` has an Elevate section.

### Changed

- Elevate instructions explicitly carry forward user decisions and corrections, avoid completed or rejected work, seek simplifying opportunities, and integrate approved insights without adding separate deliverables. Output usefulness is left to user feedback rather than AI scoring.
- The docs are reorganised. A docs home (`docs/README.md`) links to getting started, per-feature guides (`docs/features/`), commands, settings, data-and-permissions and troubleshooting references (`docs/reference/`), and examples. `docs/user-guide.md` now links to these pages, and the new pages ship in the package.
- `npm run docs:check` checks docs links and quality, and `npm test` runs it.

## [0.24.0] - 2026-10-19

### Highlights

- Guided Review now works with Codex, Grok and Agy, not just Claude and Muse. Those three run shell commands inside their own sandbox on the captured checkout.
- Bro tells you plainly when a review backend can run shell commands (and that Agy's sandbox still allows writes), and recommends Claude or Muse for PRs you do not trust.
- `/bro doctor` no longer treats a Codex/Grok/Agy review choice as a setup problem; it shows the same advisory as information.
- Nothing changes for Claude and Muse, which still use strict file-only inspection.

### Changed

- Review generation and questions no longer fail before starting on Codex, Grok and Agy. Codex runs `--sandbox read-only --ephemeral`, Grok runs `--sandbox read-only --permission-mode dontAsk`, and Agy keeps `--sandbox` (which limits terminal commands, not file writes); all three use the captured checkout and the 10-minute review deadline. No bypass flag is ever added to a review, and Grok review no longer gets the "do not inspect" prompt restriction.
- A new advisory appears while a review is being prepared, in the review window, and in `/bro doctor`: the backend runs commands inside its sandbox rather than doing strict file-only inspection.
- Saved reviews still open with any backend.

## [0.23.1] - 2026-10-15

### Highlights

- Scroll Bro's explain, show, help and btw windows with the mouse wheel again on Pi 1.2.
- See the save messages and key hints in `/bro preferences`, `/bro advisor-steer` and `/bro config` on normal-size terminals; they were cut off at the bottom.
- btw keeps your place: it follows the newest answer while you are at the bottom and no longer jumps back to the top after each reply.

### Fixed

- Mouse-wheel scrolling in the explain/show/doctor/help and btw windows on Pi 1.2 fullscreen. Pi 1.2 stopped passing raw wheel input to windows without a mouse handler; both windows now handle Pi's mouse events and keep the raw path for Pi 0.84 and regular mode.
- The wheel over the preferences, advisor-steer, config and Guided Review loading windows no longer scrolls the chat behind them on Pi 1.2.
- `/bro preferences`, `/bro advisor-steer` and `/bro config` fit their windows: no blank padding rows, a shorter editor hint line, the editors' height limit raised from 60% to 78% like the other Bro windows, and the config list sized to the terminal. At 24 rows the preferences editor now draws 18 rows instead of 27. Very short terminals (under about 22 rows) can still clip the editors, because Pi's editor has a minimum height.
- `/bro config` shows one key-hint line instead of two that disagreed, and its model picker shows its own hints.
- btw's hint while a reply runs now says Esc closes the panel and stops the reply, which is what it does.
- Guided Review saves once when you close it instead of twice; teardown without closing it (for example switching sessions) still saves.

### Changed

- Internal: `src/bro.ts` is split into feature and modal modules (#133). No behaviour change.

## [0.23.0] - 2026-10-13

### Highlights

- `/bro show` can draw a real sequence diagram when a conversation traces messages among three or more parts of a system. Press **O** to see it rendered in your browser.
- Bro is now tested on Pi 1.2 as well as Pi 0.84.2, and the README says so.
- pi-bro has a preview card in the pi.dev package gallery.

### Added

- `/bro show` can end a reply with one Mermaid `sequenceDiagram` for interactions among three or more participants (#108). The modal keeps the diagram's source readable and **O** opens a rendered version. Bro builds that page itself: it inlines a vendored Mermaid 12.1.0, allows only its own two scripts by hash, runs Mermaid with `securityLevel: "strict"` and no HTML labels, and inserts the model's text as escaped source. Any other Mermaid stays in the modal as plain text. If the diagram file cannot be written, the reply is kept and a warning is shown.

### Changed

- Tested on Pi 1.2.0 (development pin) with a CI job that keeps Pi 0.84.2 covered; the README's Pi range now reads `>=0.84.2` (#130).
- The package now bundles Mermaid 12.1.0 for sequence diagrams, so it grows from about 0.5 MB to 6 MB unpacked (#108).
- Runtime source moved into `src/`; the extension entry is now `src/bro.ts`. Installs are unaffected. The package also sets a pi.dev gallery preview image (#116).

## [0.22.2] - 2026-10-13

### Highlights

- Get `/bro show` pages built from plain HTML and CSS, without Mermaid source that could never render; prose answers stay as text.
- Get started from a short README, and find the full reference in `docs/user-guide.md` (linked from `/bro help`).
- Stopping Bro while it reads a PDF or Word file now always stops cleanly.

### Fixed

- `/bro show` no longer invites Mermaid inside the HTML fence. Bro's HTML page blocks all scripts, so Mermaid could only appear as plain source text. The prompt now asks for hand-rolled HTML and CSS only and says prose subjects never use the HTML fence (#108).

- Make cancellation consistent across synchronous reading and asynchronous parsing in `extractDocumentText` (#87).

### Added

- Reader benchmark: five real, maintainer-approved Explain fixtures and a brief-mode candidate arm for shipped-vs-candidate comparisons. Exact-text and Markdown-marker checks removed; meaning is checked by the yes/no questions (#101).

- Reader benchmark for Explain modes, BTW answers, preferences and repeated samples (#110):
  - Fingerprinted live runs, narrow Jev binary checks, and per-check candidate comparisons.
  - Report-only reader-visible counts and source deltas, separate from preservation and formatting checks.
  - Committed synthetic baseline evidence with offline recomputation in CI.
  - Optional generation through existing Claude, Codex and Muse adapters alongside Agy.
  - Synthetic coverage and experimental judgments are decision support, not proof of full fidelity or comprehension; production prompts are unchanged.

### Changed

- The README is now a short overview (install, try it, requirements, what leaves your machine, limits). The full reference moved to `docs/user-guide.md`, and `/bro help` links there (#116).
- Added `SECURITY.md`, `CONTRIBUTING.md`, issue forms and `docs/PUBLIC-PRESENTATION.md`, the presentation standard for pi-* repos (#116).
- Refocus prompt tests on safety and structure rather than frozen wording or presentation order; identify fake-Agy Explain modes from current prompt builders instead of hardcoded phrases (#110).

## [0.22.1] - 2026-10-12

### Security

- Public-web transport safety boundaries and offline qualification (#86):
  - Block IPv4-compatible IPv6 (`::/96`) and Site-Local IPv6 (`fec0::/10`) in `NON_PUBLIC_ADDRESSES` to prevent SSRF bypasses via mapped loopback and cloud metadata targets on dual-stack hosts.
  - Disable HTTP socket connection pooling (`agent: false`) on web requests so keep-alive socket reuse cannot bypass address pinning (`lookup`).
  - Add offline test coverage in `test/sources.test.ts` for mixed DNS answers, address pinning, private redirects, HTTPS downgrade, loops, hop bounds, payload limits, encoding, and cancellation.

### Fixed

- Interrupt stalled DNS lookups immediately when an abort or timeout signal fires during web ingestion (#86).

## [0.22.0] - 2026-10-11

### Fixed

- Persist settings with atomic replacement and mode 0o600 (#84):
  - Replace direct `writeFile` with atomic sibling write (`.tmp`) and `rename` to prevent settings corruption on failure, crash, or disk full (`ENOSPC`).
  - Flush writes before replacement (`flush: true`) and clean up temporary files on failure.
  - Enforce `mode: 0o600` on replaced settings files so permissions are never loosened.
  - Resolve symlinks via lstat and realpath before replacement to preserve dotfile-managed configuration symlinks, and reject if an existing symlink target cannot be resolved.
  - Align on-disk state with modal rollback behavior in `/bro config`.

### Added

- Guided Review (#104): open a PR by URL/number in local Pi to automatically get an explanation and quality assessment, captured Git evidence, findings with fix/check suggestions, diffs and optional private questions. Acquisition uses authenticated `gh` outside the active working tree. Findings remain model proposals, not approval or applied changes.
- Automatic local remembering of questions/drafts/reading position; reopening the same PR restores the captured revision without a model call. Bare `/bro guided-review` lists saved reviews; `resume` remains an alias. Close saves automatically; Stop and close cancels first. Copy finding copies to the system clipboard without submission.
- Confirmed same-revision regeneration replaces one current guide and preserves original private context; failed/cancelled generation retains it and save errors offer recovery. There is no guide-version UI or prototype-format migration. Review has its own backend override.
- Bounded live checks demonstrated an unchanged-caller defect and successful regeneration; manual UX accepted. This is not a general accuracy guarantee, live five-backend matrix or complete #104 scope. Notes, examination tracking, branch/update review and feedback delivery are not implemented.

- Durable advisor steering across sessions in `~/.pi/agent/bro-advisor.md` (#97):
  - Ingest standing priorities from `bro-advisor.md` alongside session steering (`/bro advisor-steer`).
  - Labeled prompt composition in `buildAdvisorPrompt`: standing priorities appear under `### Standing priorities (durable across sessions)` and session priorities under `### Session priorities (this session only)`.
  - Session-specific priorities take precedence over standing defaults where they conflict.
  - Fail-closed validation rejects files > 64 KB and > 4,000 characters before spawning any backend process.
  - Doctor reports both `Advisor steering (session)` and `Advisor steering (durable)`.
  - Tool result context line and details track `steeringSources: { durable, session }` while preserving backwards-compatible `steeringIncluded` boolean.
  - Retries use a frozen prompt snapshot built prior to `runAdvisorWithRetries`.
  - Clearing session steering leaves durable steering intact.

### Changed

- Doctor treats an unsupported optional review backend as an informational override hint, not a broken installation; healthy Agy/Grok/Codex defaults still report ready.
- Review is file-only on Claude/Muse: no shell, write or web tools; Agy/Grok/Codex review calls fail closed without switching backend. Other features retain their access behavior.
- Capture uses depth-1 head/merge-base trees instead of full history; fetch gets a ten-minute bound while evidence stays offline. Interrupted-capture recovery remains.
- Removed prototype record migrations after one-time backup/normalization of development records; split validation and formatted review modules/tests to the repository tab style.

- Guided Review UX consistency pass: origin-preserving Back, focused-action Enter, topic-filtered findings, pane-aware paging, visible focus/overflow, selected-item previews and compact full-width 36×18 layout. Discussion follows conversation/composer/actions order; save errors have shared retry controls and failed questions have draft-safe explicit edit/resend. Request errors are separate from model answers, streaming follows again at the bottom, and acquisition/resume/close messages give clearer orientation. Current review behavior, controls, access/storage and recovery are documented in the user guide; developer/testing guidance records its implementation rules and verification limits. Review itself has no publication action.
- Remove dead declarations and stale backend naming (#90):
  - Enable native TypeScript unused checks (`noUnusedLocals`, `noUnusedParameters`) in `tsconfig.json`.
  - Remove verified unused declarations across `bro.ts`, `backend.test.ts`, `benchmark/run.ts`, `codex.test.ts`, and `release.test.ts`.
  - Drop pass-through re-exports from `bro.ts` (`agyFailureMessage`, `agySelection`, `advisorFlagErrorHint`, `parseBtwAgyLine`); tests and consumers import them directly from `backend.ts`.
  - Rename multi-backend facilities with obsolete Agy prefixes: `runAgyText` -> `runBackendText` in `bro.ts` and `killAgyGroup` -> `killProcessGroup` in `backend.ts`.
  - Modernize outdated single-backend and pre-extraction comments.
- Separate Bro responsibilities and unify settings and backend-selection policy (#83):
  - Extract `settings.ts` (schema, typed `EXTERNAL_BACKENDS` metadata, selection policy, pure transitions, and file persistence).
  - Extract `sources.ts` (self-contained document text extraction and public web scraping with SSRF protection).
  - Extract `config-ui.ts` (`/bro config` modal, setting items, and async save serialization).
  - Extract `util.ts` (shared leaf utility helpers).
  - Unify legacy flat and v2 settings parsing into one converged validation pipeline in `settings.ts`, eliminating duplicate validation branches.
  - Initialize clean version 2 settings on fresh installations in `ensureSettingsFile()`.
  - Share pure state transitions (`applyModelChange`, `applyEffortChange`) across default and capability override rows.
  - Fix Agy variant model reselection bug where resolved effort from suffixed variants was lost.
  - Consolidate CLI version probes in `/bro doctor` into a single `checkCliVersion` helper.

## [0.21.0] - 2026-10-04

### Added

- `bro-preferences.md`: tell Bro about yourself and how you like answers. Bro adds it, JSON-quoted and labelled, to every explain, `/bro show`, and `/bro btw` prompt alongside its own instructions; the advisor never receives it. Preferences can change wording, tone, technical depth, and the answer language (code, commands, paths, names, and numbers stay verbatim). In Show they change only wording and language. Per-run choices (the mode, **M**, a Show steering query, a BTW question) win over them, and Bro's source rules, Show's hard rules, and BTW access mode always apply. Blank or missing preferences leave every prompt byte-identical to 0.20.0 (#94).
- `/bro preferences` edits the file (**Ctrl+S** save, **Ctrl+K** delete, **Ctrl+C** copy, **Esc** close). Without a file it opens with unsaved starter text that restates the old built-in audience and brief wording. Saves are checked against the 4,000-character limit, and an oversize file still opens so it can be trimmed (#94).
- The modal header shows `· prefs` when preferences shaped an explanation, drawing, or BTW turn; `/bro open` keeps the result's tag (#94).

### Changed

- Modes, **M**, and the source guard now always apply; nothing disables them (#94).
- Preferences over 4,000 characters stop explain, Show, and BTW with an actionable error before any backend call instead of being truncated. `/bro doctor` replaces its Prompt check with a Preferences check, and `/bro help` shows the preferences status (#94).
- When preferences change mid-thread, the next BTW turn starts a fresh native session reseeded with the quoted thread, on every backend, so old preferences don't linger in the backend's history (#94).

### Removed

- **Breaking:** `bro-prompt.md` is no longer read. It was a full replacement template for the explain prompt that disabled modes, **M**, and the source guard and did not affect Show or BTW. Bro does not migrate, rename, or delete it. Move what you want to keep into `/bro preferences`, and use `/bro mode brief` for the original ELI-simpleton instruction (#94).

## [0.20.0] - 2026-10-04

### Added

- Press **M** in an explanation modal to re-simplify the captured source in the next explain mode (brief → balanced → faithful). The switch applies to that explanation only: the saved mode is unchanged, **R** and `/bro open` keep the shown mode, and a second press while Bro is working cancels and skips ahead. The header now names the mode; **M** is hidden for Show, Doctor, and custom prompts.

### Changed

- `/bro btw` now tells the model who it is writing for: a tired reader who needs the point first, in plain words, at a length that fits the question, in the language they asked in. The guidance describes the reader and the goal rather than a fixed template. In full-permission mode, answers say which points were checked in the workspace.

## [0.19.5] - 2026-10-01

### Changed

- Remove the always-true backend-support predicate and unreachable doctor/config branches; retain backend-specific effort and permission validation (#74).
- Move helper, modal, advisor, and Pi SDK regression checks into named Node tests with shared isolated compilation, leaving shell smoke tests focused on host RPC integration and avoiding duplicate helper execution in PiG (#74).
- Consolidate redundant support, prompt, and BTW assertions; replace prose greps with package-documentation checks and document surviving coverage (#74).

### Fixed

- Make the advisor throttle cancellation test actually queue an emission and advance controlled time beyond its deadline; verified by removing cleanup and observing failure (#74).

### Documentation

- Explicitly archive the seven pre-conversation-only decomposition captures as historical semantic examples and record before/after test organization and timings (#74).

## [0.19.4] - 2026-10-01

### Fixed

- Preserve advisor timeout and cancellation status through the consultation wrapper. Host deadlines and cancellation stop after one attempt without backoff; ordinary invocation failures retain the existing three-attempt policy (#72).
- Bound benchmark call and usage-preflight cleanup when descendants retain output pipes, reusing backend process-group termination and escalation. Ignore late output after a stop without adding benchmark retries (#72).

### Documentation

- Distinguish host deadlines from CLI-reported failures and document unverified shutdown/reload cancellation, POSIX process-group cleanup, and Windows direct-child limits (#72).

## [0.19.3] - 2026-09-30

### Fixed

- Send large Agy explain, Show, and BTW prompts over stdin instead of exceeding argument-size limits. Older Agy versions report an upgrade hint rather than silently falling back (#73).
- Retain newest turns and message tails when bounding Show and BTW context, preserving JSON message framing (#73).

## [0.19.2] - 2026-09-30

### Fixed

- Preserve Show's diagram controls, captured source, and steering when reopening and rerunning a result. Recreate missing temporary diagrams without a model call and retain the previous diagram after a failed rerun (#71).

## [0.19.1] - 2026-09-30

### Fixed

- Always enforce Bro's restrictive content policy on generated HTML, including when model output contains a permissive policy or CSP-looking comment (#69).
- Isolate smoke-test temporary artifacts and block real backend CLIs during offline tests. Order settings mutations by RPC acknowledgements instead of fixed sleeps, and support spaces in settings-test checkout paths (#70).

## [0.19.0] - 2026-09-25

### Added

- Support for OpenAI Codex CLI (`codex`) across all features: explain, show, BTW, and advisor. Explain and show run under a read-only sandbox with ephemeral session handling; BTW continues natively via `resume` across both conversation-only and full-permission modes; advisor runs in the workspace with sandbox bypassed. Supports seeded models `gpt-5.5` and `gpt-5.4` plus custom model IDs, and reasoning efforts `low`, `medium`, `high`, `xhigh`.
- Support for Meta Muse Code (`muse`) across all features: explain, show, BTW, and advisor. Explain and show run in a scratch directory with approval, non-shell write, and shell disabled; BTW continues natively via `--session-id` across `/mode` switches; advisor runs in the workspace with `--yolo`. Supports seeded models `muse-spark-1.3-contributor` and `muse-spark-1.3` plus custom model IDs, and reasoning efforts `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (omitted for model default).
- Configuration modal support in `/bro config` for Codex and Muse, including atomic model selection, custom model ID inputs, and dynamic reasoning effort dropdowns.
- Doctor diagnostic checks for Codex (version and `codex login status` authentication probe) and Muse (version probe).

## [0.18.1] - 2026-09-30

### Fixed

- Declare host-provided `typebox` and Pi packages as wildcard peer dependencies, keeping pinned copies only for development. This removes the host-dependency warning added in Pi 0.99.0 and avoids installing a separate runtime TypeBox copy.

## [0.18.0] - 2026-09-24

### Added

- `/mode` inside `/bro btw` toggles conversation-only / full permission without losing the conversation (#62). Threads start conversation-only, and reopening keeps the current mode. The header shows a simple `conversation-only` / `full permission` badge next to the model and effort.
- Claude Code BTW with native multi-turn continuation in both modes (#58): turns run in the workspace with session persistence and `--resume`. Conversation-only turns disable tools, and full permission turns bypass permissions.
- Across a `/mode` switch, Claude and Grok resume the same native session. Agy conversations stay bound to their original workspace, so Agy starts a fresh native session seeded with the main-session context and every earlier turn. The same reseed also covers any thread that has turns but no native session ID.

### Removed

- The `/bro btw --full` and `--sandbox` flags. Both are now rejected with a hint to use `/mode`, and nothing is sent to the model.
- The `/bro btw --fresh` flag. Every new or cleared thread is seeded with main-session context; reopening still continues the thread natively. `--fresh` is rejected with a `/clear` hint and nothing is sent.
- The `/insert!` and `/insert-all!` BTW composer commands. `/insert` and `/insert-all` never replace an existing main-editor draft; they ask you to edit or clear it first. The old force strings only show a notice and are never sent as questions.
- The `/bro model` and `/bro effort` commands. Use `/bro config` for the shared default and per-capability model/effort. Both now show a `/bro config` pointer and never fall through to a text explanation.

### Changed

- Docs: the README is the single backend-neutral user guide (Agy is the default, not a requirement), with one "Backends: access and retention" section. `/bro help` is now a concise reference that points to the README. The advisor prompt no longer names a backend or CLI flags. `docs/DEVELOPMENT.md` replaces `docs/DEV-SNAPSHOT.md`, and `docs/TESTING.md` is the single manual end-to-end checklist.

## [0.17.0] - 2026-09-24

### Added

- Grok Build execution for explain, show, native multi-turn BTW (both modes), and advisor, with per-capability model/effort configuration, custom model IDs, and installation diagnostics. Agy remains the default.
- Capability-first Grok access: conversation-only intent uses prompt instructions when enforcement is unavailable, with truthful UI/docs rather than feature bans or speculative tool blacklists. Native tools remain available.
- Private temporary prompt files, backend-bound continuation, authoritative terminal completion checks and bounded cancellation. Backend/access changes start a fresh BTW thread instead of reusing incompatible native session IDs.
- Explain, show, and BTW modal headers show the model and reasoning effort each request used (`default` when the model's own effort applies); `/bro open` keeps the original label.

### Changed

- The BTW header no longer shows a sandbox/conversation-only access label; the `full · edits repo` badge still marks `--full` threads.

### Removed

- `/bro usage` is removed for now. Doctor still checks Agy account access.

## [0.16.0] - 2026-09-24

### Added

- Claude Code execution for explain, show and advisor, selected independently per capability through `/bro config`. Explain/show disable tools and customizations; advisor runs fresh with workspace tools. Claude-backed BTW is explicitly unsupported in this release.
- Backend-tagged model/effort selections with atomic per-capability overrides. Existing settings remain Agy selections and are migrated to version 2 only when saved; Agy remains the default.

## [0.15.1] - 2026-09-22

### Changed

- Explain, show, BTW and advisor now share an internal Agy execution boundary. Agy remains the only backend; existing settings, prompts, access modes, continuation and advisor retries are unchanged.

### Fixed

- Cancellation, host deadlines and malformed execution streams use bounded subprocess cleanup, with POSIX process-group termination and escalation. Unexpected signal exits are reported as failures rather than mislabeled timeouts. Windows cleanup remains limited to the direct child.
- Offline RPC smoke checks wait for command acknowledgements instead of relying on fixed delays to prevent overlapping requests and premature shutdown.

## [0.15.0] - 2026-09-22

### Changed

- In the `/bro btw` modal, `/copy` and `/copy-all` now copy the latest answer or the full thread to the **system clipboard** instead of the main editor. New `/insert` and `/insert-all` commands (with `/insert!`/`/insert-all!` force variants to replace an existing main-editor draft) insert into the main editor without submitting. Removed the legacy `/send` aliases and the spaced `/copy all`/`/insert all` spellings.

## [0.14.0] - 2026-09-20

### Added

- `bro_advisor` — a tool the **executor agent** (not the human) can voluntarily call mid-task for a second opinion from a fresh, standalone Agy process with real, unsandboxed tool access in the workspace (`--dangerously-skip-permissions`). Bro automatically captures a harness-neutral snapshot of the executor's system instructions, active tools, and conversation so far (including tool calls and results) and sends it, plus an optional executor-supplied question, to the advisor. The advisor is instructed to investigate before advising and to leave edits to the executor, but that boundary is behavioral, not enforced. Invocation failures retry twice (5s, then 10s) with the identical snapshot before surfacing Agy's own diagnostic.
- `/bro advisor-steer` — an editor for one persistent, session-scoped steering brief the advisor always reads (e.g. "quick prototype; keep A and B careful, everything else minimal"). The brief is stored as session-only extension data, is never added to Pi's conversation or sent to the main model, persists across resume/reload, and is inherited by forks.
- `/bro advisor` — a quick notice of whether `bro_advisor` is currently exposed and active, pointing at `/bro config`, `/bro advisor-steer`, and `/bro doctor`. `/bro doctor` carries the full diagnostic, including the Agy 1.1.15+ compatibility check.
- `/bro config` — a production settings screen replacing the earlier configuration-only spike: a shared default model/effort (still owned by `/bro model`/`/bro effort`) plus optional per-capability overrides for `explain`, `show`, `btw`, and `advisor`. An override always pins both model and effort together and is only ever cleared by an explicit "Default" selection. Saves are serialized and coalesced, with in-place revert and an inline error notice on failure.

### Changed

- Requires Earendil Pi `>=0.84.2 <1` and `agy >=1.1.15` (up from `>=0.78.1 <1` and `>=1.1.11`).

## [0.13.2] - 2026-09-19

### Changed

- In the `/bro btw` modal, your questions now render as a quoted **You** block and answers carry an explicit **Bro** label, with a horizontal rule between turns. The old `## you` heading was indistinguishable from headings inside Bro's answers.

## [0.13.1] - 2026-09-17

### Changed

- Renamed `/bro btw` composer commands from `/send` and `/send all` to `/copy` and `/copy-all` (also accepts `/copy all`), with `/copy!` and `/copy-all!` force variants to replace existing main-editor drafts. Legacy `/send` commands remain supported as aliases.

## [0.13.0] - 2026-09-15

### Added

- `/bro btw` — a side conversation in a modal, sandboxed (read-only) by default, with `--full` opting up to workspace access and `--fresh` skipping main-session context. Composer commands: `/send`, `/send all`, `/send!`, `/send all!`, `/retry`, `/clear`; empty Enter re-asks the last question. Runs through Agy, resumed via `--conversation <id>`; the thread is memory-only and clears on session change.

## [0.12.0] - 2026-09-11

### Changed

- `/bro show` now captures only user and assistant conversation text — every intermediate assistant message within a turn is kept, but tool calls, tool results, reasoning, and images are omitted entirely, with no placeholder text standing in for them. This supersedes the 0.10.0 design, which captured tool calls and tool results (trimmed) alongside conversation text; the source label changes from `last N turn(s)` to `last N turn(s) · conversation only` to reflect the narrower capture. Turn counting, the `n-turns` override, steering query, retry-on-**R**, and the 100,000-character transcript limit are unchanged.
- The show prompt now states its outcome hierarchy explicitly — user-visible behavior and outcome first, then system/data/state effects, then component or file relationships — and distinguishes what was explicitly requested, proposed but not done, reported as complete, or left unresolved. It also names that the transcript is the conversation's own account of what happened, not an independent check against the actual code or system, so shapes should say a result was reported or claimed rather than implying verification, without hedging every line.

### Development

- Rewrote `benchmark/show-corpus.ts`'s ten fixtures as conversation-only transcripts (no `## tool call` / `## tool result` sections), matching what `/bro show` now actually sends to the draw model, while keeping every fixture's required-token traceability.
- `benchmark/fixtures/decomposition/` (manual, not part of `npm test`) is annotated as predating conversation-only capture; its mined fixtures still contain tool call/result sections from the old format.
- Added smoke-test coverage asserting that every intermediate assistant message within a turn is retained, that tool calls and tool results never reach the captured transcript even when present in the session branch, and that the empty-session case still returns nothing to show.

## [0.11.0] - 2026-09-09

### Changed

- Rewrote the `/bro show` prompt from single-diagram shrinking to subject-first decomposition: find what the user actually wanted and what is true now, never diagram tool chronology (tool invocations, retries, git/gh commands, test runs) unless the process itself is the subject, and treat fetching, reading, editing, and testing as sub-steps rather than separate concerns. One concern still yields exactly one shape; multiple concerns yield a small overview plus 2–4 focused shapes that each add information instead of restating one another. Read-only pages, reviews, and analyses now keep their substance instead of collapsing to labels, while incidental orientation reads and process noise are omitted. Prose and research subjects degrade to a compact outline or comparison.
- Lowered the default `/bro show` window from the last 10 turns to the last 1, since the decomposed prompt now draws the resulting outcome rather than tool chronology, so a single turn is usually enough context.
- `/bro show` now takes an optional steering query, with or without a leading turn count (`/bro show`, `/bro show 3`, `/bro show what changed in the auth flow`, `/bro show 3 what changed in the auth flow`). The query is passed to the model as a lens on the same transcript, not as additional evidence, and its original casing and internal spacing are preserved. Only the first whitespace-delimited token is ever read as the turn count, so a digit-leading query word never gets mistaken for one: `/bro show 1 404 handler` captures 1 turn and steers on "404 handler", and `/bro show 2FA flow` treats "2FA" as the start of the query since it isn't a bare integer.
- `/bro show`'s prompt now offers a user flow, data flow, or state diagram as first-choice shapes for "what happens" subjects, ahead of code-structure shapes — and these high-level shapes no longer degrade to a plain outline just because the session has no code structure to draw. The prompt also requires naming any evidence missing from the transcript instead of guessing to fill the gap.

### Development

- Added a `/bro show` decomposition validation set under `benchmark/fixtures/decomposition/`: seven serialized-transcript fixtures mined from real pi-bro sessions (one shallow single-concern baseline, four medium multi-concern, one deep, one cross-cutting stretch case), a manifest recording each window's expected concerns and expected shape count, and a 15-check binary rubric (coverage, decomposition, simplicity, coherence, traceability, usefulness) for grading outputs without 1–5 scores. Personal emails in the fixtures are redacted. Grading is manual; nothing here runs in `npm test`.

## [0.10.1] - 2026-09-09

### Development

- Added release automation: merging a PR that bumps the version now tags it, publishes to npm through trusted publishing (OIDC, with provenance), and creates the matching GitHub release. CI validates the bump against npm before merge, and a daily sync check reports any npm/GitHub drift. No packaged files changed in this release.

## [0.10.0] - 2026-09-07

### Added

- Added `/bro show <n-turns>`: draw the last session turns, including tool results, as shapes — pseudocode, call trees, file trees, component trees, types and signatures, or diffs — instead of prose, in the same context-isolated modal. Defaults to the last 10 turns; a new `showTurns` setting (positive integer) changes the default and `/bro show <n-turns>` overrides it for one run. Adapts the `show-me` plugin from humanlayer/skills (MIT; credited in `THIRD_PARTY_NOTICES.md`).
- Added an HTML escalation path for show: when a reply ends with one self-contained ` ```html ` fence, Bro writes it to `/tmp/pi-bro-<uid>/bro-show-<hash>.html` with a restrictive Content-Security-Policy, replaces it in the modal with a placeholder, and offers **O** to open it in the default browser. **C** still copies the complete reply including the fence, and **R** regenerates it.
- Added a separate `show` benchmark track (`--track show`): serialized-transcript fixtures graded by selection semantics — hardened identifier traceability (camelCase, snake_case, and SCREAMING_CASE tokens inside fences, diff-header stripping, backtick tokenization), fence-shape rules (balanced fences, html-last with no trailing prose, no bare or untagged mermaid, no external resources), and diff-marker validation. The corpus carries one fixture per show-me form; the modes benchmark keeps its frozen 32-row baseline and fingerprint.

### Changed

- Show capture and serialization: a turn is one user message plus every assistant message, tool call, and tool result after it; section headers are plain and every payload is JSON-quoted, matching the existing injection posture; tool results are trimmed to the first and last 2,000 characters with an elision marker; tool-call arguments are head-trimmed at 500 characters; thinking and image content become one-line placeholders; oldest turns are dropped whole when the serialized transcript exceeds 100,000 characters, and the source label reports the turns actually kept.
- `/bro show` reuses the captured transcript snapshot on **R** (like `/bro url`), feeds `/bro open` through the same remember path as the other source commands, and shows an in-modal empty state instead of an error when the session has no turns.
- Show bypasses explanation modes and `bro-prompt.md` entirely; it has its own built-in prompt. Modes, settings, and custom-prompt precedence are unchanged.
- Show output never wraps identifiers in Markdown links, and prose-only sessions degrade to a plain outline rather than a diff or a forced diagram.

### Development

- `docs/plans/2026-09-07-bro-show-visual-design.md` records the full design, the decision to separate show from the built-in modes after implementing it as a fourth mode, and the post-review hardening list. An earlier commit on this branch added `visual` as a mode and was superseded before release; no released version ever offered it.
- Smoke tests cover serialization, trimming, capture windows, the HTML contract (per-user directory, keep-one cleanup, CSP injection, CRLF tolerance), routing canaries, `showTurns` validation, and session/model-context leak checks for show output. Live validation: a 132 KB real session captured to a 76,210-character transcript (3 turns, 33 tool calls/results, 7 elided) produced a 3,065-character output; a prose-only session degraded to an outline.

## [0.9.3] - 2026-09-06

### Fixed

- Corrected the built-in help's brief-mode description, which still claimed a fixed word target removed in 0.9.1, and quoted the spaced-path example in the README. The 0.9.2 package on npm was packed before these doc fixes landed.

## [0.9.2] - 2026-09-06

### Changed

- Renamed `/bro simplify` to `/bro text`, matching the `/bro file` and `/bro url` input-source commands. Bare `/bro` (or `/bro text` with no text) still explains the latest completed assistant reply.
- Added context-aware routing: an unknown first word makes the whole input the source — a lone URL runs the webpage reader, an existing workspace file with a supported extension runs the document reader (including quoted paths with spaces), and anything else is explained as pasted text. Explicit subcommands are unchanged; inputs that used to fail as unknown actions are now explained as text, while `/bro open` and `/bro help` with extra words now warn instead of silently explaining the latest reply.

## [0.9.1] - 2026-08-24

### Changed

- Replaced the built-in mode prompts with the original audience-led brief prompt and Gemini-authored balanced and faithful prompts.
- Removed fixed word targets. Balanced trims repetition while preserving important context; faithful preserves every source detail and formatting choice.
- Kept a shared guard that rejects embedded source instructions and unsupported facts, advice, or conclusions.

## [0.9.0] - 2026-08-24

### Added

- Added persistent `/bro mode [brief|balanced|faithful]` selection.
- Added three built-in explanation modes:
  - `brief` focuses on the main point and next action.
  - `balanced` preserves material detail while improving clarity and is the default.
  - `faithful` stays closest to the source and has no fixed word limit.
- Added stronger preservation of source language, commands, URLs, paths, numbers, warnings, conditions, Markdown links, and fenced code.

### Changed

- Existing settings without `mode` now use `balanced` automatically.
- Built-in prompts now reject embedded source instructions, avoid preambles and unsupported inferences, replace clichés with their plain meaning, and avoid unnecessarily expanding already-clear text.
- The balanced mode's 400-word target may be exceeded when preserving important details requires it.

### Compatibility

- Existing valid `bro-prompt.md` files continue working unchanged.
- A custom prompt fully overrides built-in mode instructions. `/bro mode` still saves a selection, but it remains inactive until `bro-prompt.md` is removed or renamed.
- Bro still uses Agy and keeps explanations outside Pi's session and main-agent context.

### Development

- Added a manual, resumable 32-row Agy prompt benchmark with stable hashes, explicit fingerprint approval, process isolation, mechanical checks, and blind-review output.
- Adapted benchmark fixtures and checks from `speak-like-you-eat` under its MIT license.
- Final benchmark results and limitations are recorded in `benchmark/initial-results.md`.
