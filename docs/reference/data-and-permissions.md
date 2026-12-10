# Backend access, privacy and retention

[Docs home](../README.md) · [All commands](commands.md) · [Safety and permissions](data-and-permissions.md)

## Backends: access and retention

Bro uses each CLI's own account and billing route, never Pi provider
credentials, and does not copy credentials or rewrite backend configuration.
Each backend and your model provider may retain sessions, logs, and request
data under their own settings and policies.

The **Pi** backend is the in-process exception: it does not spawn a CLI. It runs a
Pi SDK session inside the host process using your own Pi model registry and its
configured credentials, so it uses the same account route as your Pi session.

| | Explain / show | BTW conversation-only | BTW full permission | Advisor | Guided Review |
| --- | --- | --- | --- | --- | --- |
| **Agy** | Temporary directory, Agy sandbox | Temporary directory, Agy sandbox | Workspace, permissions bypassed | Fresh workspace process, permissions bypassed | Captured checkout, Agy sandbox (shell and in-project writes allowed; advisory) |
| **Claude Code** | Scratch directory, tools/MCP/skills disabled, no session persistence | Workspace, tools disabled | Workspace, permissions bypassed | Fresh workspace process, permissions bypassed | Restricted Read/Grep/Glob only; confined checkout, no persistence |
| **Codex** | Scratch directory, read-only sandbox, ephemeral session | Workspace, read-only sandbox | Workspace, approvals and sandbox bypassed | Fresh workspace process, approvals and sandbox bypassed | Captured checkout, read-only sandbox, ephemeral (shell-enabled; advisory) |
| **Pi** | No tools at all (isolated in-process session) | No tools at all | Workspace, read/bash/edit/write (no nested delegation or MCP) | Workspace, read/bash/edit/write (no nested delegation or MCP) | Captured checkout, read/grep/find/ls only (no shell) |

- Codex's read-only sandbox is not a tool-free mode: workspace reads and
  sandboxed commands remain available, including for Guided Review. Bro does
  not disable configured MCP servers or web search; their access is governed
  by Codex configuration.
- Agy's Guided Review runs under `--sandbox`, which restricts terminal
  commands but still permits writes inside the project; it has no file-only
  tool filter.
- Claude's restrictions are tool/configuration settings (with safe mode), not
  an OS sandbox; built-in and managed Claude behavior can remain. Running a
  permission-bypassing mode as root may be rejected by Claude.
- BTW continues natively: Agy by conversation ID, Claude by
  `--resume`, and Codex by `resume` of the same session,
  including across `/mode` switches. An Agy conversation stays bound to the
  workspace it started in, so after a `/mode` switch — or whenever a thread
  has turns but no native session ID — Bro starts a fresh native session
  seeded with the main-session context and every earlier turn. Pi keeps its side
  session in memory only (nothing is written under `~/.pi/agent/sessions`) and,
  like Agy, drops it on a `/mode` switch.
- Pi runs in-process with no CLI, no extensions, no skills, no prompt templates,
  no context files, MCP or codemode, and auto-retry and compaction disabled. Its
  Guided Review uses read/grep/find/ls only and cannot run shell commands, and it
  ignores the captured checkout's `.pi/settings.json` so an untrusted PR cannot
  steer the reviewing session. In restricted explain/show/elevate/btw it has no
  tools at all.
- Cancellation, deadlines, and invalid output streams stop the backend's
  process group on POSIX, escalating after a five-second grace period. On
  Windows only the direct child is targeted. Detached shell work or external
  services a backend started are not contained. Bro removes its private
  temporary prompt files.

### Configuration precedence

When resolving backend, model, and reasoning effort:
1. **Per-capability override**: `overrides.<capability>` (`explain`, `show`, `btw`, `advisor`, or `review`) pins that capability's complete selection.
2. **Shared default**: otherwise the capability inherits `default` (root `model`/`effort` in older flat files).
3. **Backend-specific normalization**: Agy selections are mapped against its installed catalog (suffixed variants, fixed-effort models); Pi selections are `<provider>/<id>` physical models resolved against your Pi registry.
4. **Initial file creation only**: `PI_BRO_MODEL` has no effect once the settings file exists.

When resolving turn count for `/bro show`:
1. **Command argument**: an explicit count like `/bro show 3` or `/bro show 1 query` (or `/refresh 3` inside Show) overrides for that run.
2. **Saved setting**: `showTurns` (defaults to 1).

When shaping an answer, each part has one owner:

| Part | Decided by |
| --- | --- |
| Bro's source rules: quoted source treated as data, no added facts, Show's traceability rules, BTW access mode | Built in; nothing overrides them |
| How much of the source an explanation keeps | The mode: **M** for one explanation, otherwise the saved `mode` |
| What a Show drawing focuses on | The steering query |
| Who the answer is for: wording, tone, depth, and answer language | Your [preferences](settings.md#preferences), otherwise Bro's built-in defaults |

## Architecture docs

`/bro architecture` inherits the BTW backend/model/effort selection but uses Guided Review's **restricted inspection execution** (fresh, non-continuing call), against a temporary copy of non-ignored project files. Model text, source files it reads, optional focus and preferences go to the selected provider. Bro does not automatically send the main Pi conversation.

Claude and Pi provide file-only inspection. Codex runs a shell-enabled read-only sandbox. Agy's inspection sandbox **can write inside the temporary project copy**. A temporary directory does not constrain a CLI's global filesystem/network access. Bro's own import writes only checked `docs/architecture/` files; this is not a blanket guarantee about backend side effects. Project content remains untrusted data.

Excluded/large/binary files are not in the snapshot; Bro validates graph paths and Markdown links and checks that source/target files did not change before import. Snapshot checks cannot prove semantic accuracy or guarantee multi-file atomicity across abrupt host shutdown. The temporary copy and the model proposal are removed when the operation completes. Files under `docs/architecture/` remain normal repo documents. No autonomous commits or background runs.

See [feature guide](../features/architecture.md).

## Privacy and safety

- **Copy Markdown:** `/bro copy` reads the last completed assistant reply from the current Pi session and lets you edit it in a temporary modal. Preview renders locally. Ctrl+C writes to the system clipboard, which other apps may read. No backend request, saved file, session record, or Pi message changes.

- **Overthink requests:** when you trigger a manual check, or after a normally settled Pi turn if you opted into automatic checks, Bro makes one additional provider call using Pi's active model and the untouched current session projection (including exposed tool evidence and compaction/branch summaries), appending the Overthink review prompt with a numbered `[#n]` Source index and any saved `bro-preferences.md` (for tone and language only). Overthink never executes tool calls; a `toolUse` response is rejected without executing the tool and recorded as a check failure. The provider may retain input under its policy. Results, failures, and branch opt-out overrides are stored in private Pi session custom entries, not LLM turns; the global automatic setting uses `bro-overthink-defaults.json` in the agent home (preserving any legacy saved question list). Keeping the prefix untouched supports provider cache reuse, but this cannot promise a cache hit or fixed incremental cost. Features → Overthink has an on/off switch (off by default). The viewer displays provider-reported input/cache-read/cache-write/output/reasoning tokens and USD cost when available; a reported cache-read value of zero may mean either a cache miss or unsupported caching. See [Overthink](../features/overthink.md).

- **External requests**: Bro sends the latest completed assistant response,
  pasted text, extracted document text, extracted webpage text, or recent
  session conversation text (tool calls, tool results, reasoning, and images
  omitted) to the selected backend and its configured model provider.
- **Elevate requests**: `/bro elevate` sends your objective, preferences, and all user/assistant text on the current branch by default, without a fixed history cap. Its visible Context switch can include tool-call arguments and text results (Full), potentially including sensitive file contents or command output. Both modes exclude hidden reasoning and image binaries. Only explicit Retry after a context-overload error trims older history; the UI discloses reduced context. Its optional rewrite call includes only approved findings. It makes fresh restricted calls through the BTW model setting, but a backend's restricted mode is not a universal file/network sandbox. Elevate never edits or submits Pi's main draft. The user may copy the revision and paste it manually. See the [Elevate guide](../features/elevate.md).
- **Side conversation requests**: `/bro btw` sends your side questions and the
  seeded main-session conversation text (plus earlier turns when a native
  session is reseeded) to the selected backend. In full permission mode the
  side agent can additionally read and edit the workspace.
- **Grill Me requests**: `/bro grill-me` sends the user-supplied topic, their answers, the full private Grill Me transcript so far, preferences, and up to 8 recent main-session text turns (40,000 characters) to the BTW-selected provider. It runs **fresh** each turn in the current workspace, via the Guided Review *inspection execution path* (not the Guided Review UI or checkout). Claude and Pi use file-only tools; Codex uses a read-only sandbox with shell; **Agy can still write inside the project**. The model is always told not to edit or run mutating commands, but a prompt instruction is not an enforced restriction. Optional `/access full` explicitly uses a fresh, full-permission backend call and gives the backend unrestricted tools; it never happens automatically. Grill Me and BTW hold separate in-memory threads, and nothing enters the main agent unless the user inserts it into an empty editor. See [Grill Me](../features/grill-me.md).
- **Guided Review requests**: PR identity/description, captured diff, relevant private discussion and preferences go to the selected backend, which can inspect captured files. Main-session context is not attached. Claude (`--restricted`, file tools only) and Pi (`read/grep/find/ls` only, in-process) use strict file-only inspection and are recommended for untrusted PRs. Codex inspects the captured checkout under a read-only sandbox; Agy's `--sandbox` still allows in-project writes. Both run shell commands and show an advisory. Prompt injection can still corrupt conclusions or reveal captured content to the provider; this is not a general confidentiality guarantee. See [Guided Review access and storage](../features/guided-review.md#access-privacy-and-storage).
- **Preferences**: `bro-preferences.md` is sent with every explain, Show,
  BTW, Elevate, Grill Me, Guided Review, and Overthink request. It is never sent to the advisor or
  added to Pi's main conversation.
- **Advisor requests**: `bro_advisor` sends the executor agent's system
  instructions, active tool list (excluding `bro_advisor`), ordered
  conversation history including tool calls and tool results (unlike Show,
  which omits them), your steering brief, and the executor's optional question
  to the selected backend. Reasoning and image bodies are omitted with explicit
  markers (`[reasoning omitted]`, `[image omitted]`). The advisor process runs
  in your workspace with auto-approved permissions; its instruction to only
  advise is behavioral, not an enforced boundary.
- **Access enforcement** differs by backend; see
  [Backends: access and retention](data-and-permissions.md#backends-access-and-retention). Prompt
  instructions are not access enforcement.
- **Context isolation**: Bro does not add explanations, BTW answers, or the
  steering brief to Pi's conversation history or main-agent context. BTW text
  reaches the main conversation only after the user copies, pastes, and submits it, and advisor
  results appear as normal tool results in the executor's transcript.
- **Saved reviews**: Guided Review records, questions, drafts and captured Git source persist under the host's `getAgentDir()/bro-reviews/`. No automatic cleanup or sync is provided; see [storage and removal](../features/guided-review.md#access-privacy-and-storage).
- **Private session continuity**: completed BTW and Grill Me turns, modes, drafts, the latest Simplify state and the last Show result are saved as Pi `custom` entries inside the current session file. They survive normal reload/restart and are never added to the main model or Advisor snapshot. A fork initially inherits earlier entries; later updates stay on its own branch. This is local disk storage, not a global memory store or an abrupt-crash guarantee. Backend-native sessions may persist independently.
  Standing Advisor priorities are stored in `~/.pi/agent/bro-advisor.md`, and
  the session steering brief uses another `custom` entry (`bro-advisor-steering`). Session entries remain readable to anyone with the session file; export/sharing may include them. The private boundary is model-context isolation, not encrypted storage or export redaction.
- **File access**: `/bro simplify file` reads regular files at the selected relative or
  absolute path, including outside Pi's current workspace and through symlinks.
  Normal OS permissions apply. Bro's extractor does not modify the files.
- **Web requests**: `/bro simplify url` connects directly to the target website. The site
  sees your IP address and Bro's user agent. Bro sends no browser cookies,
  authorization, or referrer information, and it refuses local, private, and
  reserved network destinations, including redirects. Avoid private or signed
  URLs whose query string contains secrets.
- **Web extraction**: Bro parses downloaded HTML locally without executing page
  scripts or loading page subresources. It sends the extracted readable text,
  including links preserved in that text, to the selected backend; it does not
  separately send the requested URL or raw page HTML.
- **Show diagrams**: When a `/bro show` reply contains visual views (Mermaid, SVG, or HTML/CSS), Bro writes a session-scoped interactive viewer page to `pi-bro-<uid>/bro-show-<session>.html` in your system temp folder with a strict Content-Security-Policy (`script-src` restricted to Bro's bundled Mermaid and viewer controller hashes, no external network requests), and opens it in your browser only when you run `/open` or press **Ctrl+O**. View data is embedded as escaped JSON (`application/json`). Model-authored HTML and SVG views render inside `<iframe sandbox srcdoc>` with an empty `sandbox` attribute (no scripts, no same-origin access). Mermaid views render with `securityLevel: "strict"` and `htmlLabels: false`. `/copy` copies the latest summary and raw diagram blocks.
- **Clipboard**: **C**, `/copy`, `/copy-all`, and Guided Review's Copy finding copy text to your system
  clipboard, where your operating system or clipboard manager may retain it.

### Antigravity (`agy-bro`)

When running `agy-bro` or the Antigravity MCP plugin (`~/.gemini/config/plugins/pi-bro`), personal memories (`bro-memories.json`), response preferences (`bro-preferences.md`), and durable advisor steering (`bro-advisor.md`) stay shared under `~/.pi/agent/` (`$PI_CODING_AGENT_DIR`), while AGY settings (`bro-settings.json`), hook live-session tracking (`sessions/live/<conversationId>.json`), and private sidecars (`sessions/<conversationId>.jsonl`, `0600`) are isolated under `~/.pi/agent/bro-agy/` (`$PI_BRO_AGY_DIR`).

- **`bro_advisor` MCP:** Binds strictly to host `antigravity.google/conversation_id` metadata and the hook-recorded live session; sends the parsed transcript (up to 120,000 characters), steering, and optional `question`, without Antigravity's host system instructions or active tool list. Runs in the workspace with permissions auto-approved (`workspace-full`).
- **`agy-bro overthink`:** Manual only; runs the configured `explain` backend/model in `restricted` mode on a serialized transcript plus `bro-preferences.md` (does not use Antigravity's active model or report provider token/cost usage).
- **Child recursion & env:** Child CLI runs strip `ORCA_*` and host session `ANTIGRAVITY_*` vars (preserving user config/auth overrides) and set `BRO_INTERNAL_CHILD=1`. See the [Antigravity guide](../antigravity.md).
