# Antigravity (`agy-bro`)

[Docs home](README.md) · [All commands](reference/commands.md) · [Safety and permissions](reference/data-and-permissions.md)

`pi-bro` ships a companion integration for **Google Antigravity** (`agy` CLI):

1. **Antigravity MCP & hook plugin (`~/.gemini/config/plugins/pi-bro`)** — gives your Antigravity agent `about_user` (read-only personal memories) and `bro_advisor` (second-opinion backend call) plus lightweight `SessionStart`, `PreInvocation`, and `Stop` lifecycle hooks that record active conversations (no `PreToolUse` tool-interception hook is registered).
2. **Standalone `agy-bro` TUI CLI** — opens Bro's private interactive modals (`simplify`, `show`, `elevate`, `remember-me`, `overthink`, `config`, `doctor`, `preferences`, `advisor-steer`, `mode`) in a split terminal pane or separate terminal alongside Antigravity. *(Antigravity desktop app integration has not been separately qualified yet.)*

## Requirements & install

- **Node.js** `>=22.19.0` on **macOS or Linux** (Windows is untested). Pi itself is **not** required.
- **At least one signed-in coding CLI** on your `PATH`: [`agy` (`>=1.1.15`)](https://antigravity.google/docs/cli-install), [`claude`](https://docs.anthropic.com/en/docs/claude-code), or [`codex`](https://github.com/openai/codex). Fresh installs default to `agy`.

Install `pi-bro` globally with npm (`>=7` automatically installs `@earendil-works/pi-tui`; if you use `pnpm`, `yarn`, or `npm --legacy-peer-deps`, install `@earendil-works/pi-tui` alongside it):

```sh
npm install -g pi-bro
agy-bro install
```

- `agy-bro install` symlinks the bundled plugin into `~/.gemini/config/plugins/pi-bro` (pass `--copy` to copy standalone files instead, `--link-bin` to also symlink `~/.local/bin/agy-bro`, or `--force` to replace an existing install).
- Verify your setup without calling a model:

```sh
agy-bro doctor --plain
```

- Start a **new** Antigravity session after `agy-bro install` so Antigravity loads the hooks and MCP tools (`about_user` and `bro_advisor`).

## Antigravity plugin tools

- **`about_user`** — Read-only lookup into personal memories saved via `agy-bro remember-me` (shared with Pi at `~/.pi/agent/bro-memories.json`).
- **`bro_advisor`** — Spawns a fresh external backend process (`agy`, `claude`, or `codex`) with your steering priorities (`~/.pi/agent/bro-advisor.md` + per-session steering via `agy-bro advisor-steer`). Bro binds each consultation strictly to the host-provided MCP metadata `antigravity.google/conversation_id` and the hook-recorded session record (`sessions/live/<conversationId>.json`).

> [!WARNING]
> **`bro_advisor` runs in your workspace with permissions auto-approved (`workspace-full`).**
> It can read, edit, and run commands; *"advise, don't edit"* is only a behavioral prompt instruction, not an enforced sandbox. It also sends your parsed conversation transcript (including tool calls and tool outputs, up to 120,000 characters), steering brief, and optional question to the configured advisor provider.

## Standalone CLI commands

Run `agy-bro` in a split pane or terminal next to Antigravity:

| Command | Purpose |
| --- | --- |
| `agy-bro` / `agy-bro simplify [latest\|text ...\|file ...\|url ...]` | Plain-language explanation of the latest Antigravity reply or another source |
| `agy-bro show [n-turns] [query]` | Interactive browser diagrams (`Mermaid`, SVG, HTML/CSS) with follow-ups |
| `agy-bro elevate [request]` | Surface missing expert considerations and rewrite a task before sending it |
| `agy-bro remember-me [thought]` | Clarify and explicitly `/save` private personal memories (`about_user`) |
| `agy-bro overthink` | Run or inspect a manual second-look check using your configured `explain` backend/model |
| `agy-bro advisor-steer` | Edit per-session priorities for `bro_advisor` (requires a tracked `--session` or picked live session) |
| `agy-bro config` / `agy-bro preferences` / `agy-bro mode [brief\|balanced\|faithful]` | Configure models/overrides, response preferences, and explanation mode |
| `agy-bro sessions` / `agy-bro doctor [--plain]` | List tracked live Antigravity sessions and verify plugin/CLI setup |

- **Session targeting:** Pass `--session <id>` or `--transcript <path>` explicitly. Without those flags:
  - Explicit `simplify text ...`, `simplify file ...`, and `simplify url ...` use your current working directory without attaching to a live session.
  - Session commands (`simplify latest`, `show`, `overthink`, `advisor-steer`) match your current working directory first: a single match attaches automatically, while multiple workspace matches or a fallback to another workspace open an interactive picker in a TTY (never silently attaching across workspaces; pass `--session <id>` or `--transcript <path>` to skip the picker). Modal commands require an interactive TTY (`install`, `uninstall`, `sessions`, `mode`, `doctor [--plain]`, `--help`, and `--version` run without a TTY).
  - Optional-session commands (`elevate`, `remember-me`, and bare `agy-bro` / `simplify`) attach within your current working directory when matching (or run standalone if none match).
  - `--transcript <path>` without `--session` is read-only and does not persist private sidecar entries (`show`, `simplify`, `overthink`; `advisor-steer` requires `--session <id>` or a live session and rejects `--transcript` alone).
- **Config mapping:** In `agy-bro config`, the in-process `pi` backend is hidden, `elevate` and `remember-me` inherit the **BTW** override, and `simplify` and `overthink` use the **Explain** override (`agy-bro overthink` runs in `restricted` mode on a serialized transcript plus `bro-preferences.md` and does not report provider token/cost usage).
- **Doctor modes:** `agy-bro doctor` opens the interactive TUI report; `agy-bro doctor --plain` (automatic when non-TTY) prints Markdown to stdout without making model completions.
- **Not in `agy-bro` v1:** `/btw`, `/grill-me`, `/copy`, `/guided-review`, `/architecture`, and automatic background Overthink checks remain Pi-only in v1 (Antigravity `Stop`-hook Overthink is deferred).

## What leaves your machine

- **Simplify (`agy-bro simplify`):** Sends only your chosen source (pasted text, extracted file/webpage text, or `latest` completed assistant reply—omitting `tool_calls` and `GENERIC` tool outputs) plus preferences (`bro-preferences.md`) to your `explain` backend CLI and provider.
- **Show (`agy-bro show`) and Elevate (`agy-bro elevate`):** Send preferences (`bro-preferences.md`) and parsed transcript messages (excluding `SYSTEM_MESSAGE`, `CHECKPOINT`, reasoning, image binaries, and canceled planner drafts; `Show` also omits `tool_calls` and `GENERIC` tool outputs, while `Elevate` includes them only in `Full` mode) to your selected backend CLI and provider; `Show` follow-up requests also send earlier `Show` turns and the source of the currently displayed visuals.
- **Remember Me (`agy-bro remember-me`):** Sends preferences (`bro-preferences.md`), your private `Remember Me` dialogue turns and current proposal draft, all saved short-memory statements from `bro-memories.json` plus up to 12 matching expanded memory entries (and the proposal's edit target if outside those 12) for conflict/overlap checking, and—when attached to a session—recent parsed user/assistant transcript turns (capped at 8 turns / 12,000 characters, omitting `tool_calls` and `GENERIC` tool outputs). See [Safety and permissions](reference/data-and-permissions.md#privacy-and-safety).
- **Overthink (`agy-bro overthink`):** Sends the serialized transcript (including `tool_calls`, `GENERIC` tool outputs, and `ERROR_MESSAGE`, while omitting `SYSTEM_MESSAGE`, `CHECKPOINT`, reasoning, image binaries, and canceled planner drafts) plus `bro-preferences.md` to your `explain` backend CLI and provider.
- **`bro_advisor` MCP:** Sends the parsed transcript snapshot (including tool calls and outputs, bounded at 120,000 characters), durable + session steering, and optional `question`. Unlike Pi, Antigravity's host system instructions and active tool list are not exposed to MCP tools.
- **Child isolation & credentials:** Bro runs each CLI as you with its own sign-in/environment, strips host session/IPC vars (`ORCA_*` and session `ANTIGRAVITY_*` vars while preserving user config/auth vars such as `ANTIGRAVITY_APP_DATA_DIR`, `ANTIGRAVITY_CONFIG_REL_DIR`, and `AGY_CLI_*`), and sets `BRO_INTERNAL_CHILD=1` so Bro's plugin disables itself inside child invocations.

## Storage & Pi coexistence

`agy-bro` shares personal context with Pi while isolating Antigravity runtime settings and private session state:

| Data | Location | Shared with Pi? |
| --- | --- | --- |
| Personal memories (`about_user`) | `~/.pi/agent/bro-memories.json` | Yes (`$PI_CODING_AGENT_DIR`) |
| Response preferences | `~/.pi/agent/bro-preferences.md` | Yes (`$PI_CODING_AGENT_DIR`) |
| Durable advisor steering | `~/.pi/agent/bro-advisor.md` | Yes (`$PI_CODING_AGENT_DIR`) |
| AGY settings | `~/.pi/agent/bro-agy/bro-settings.json` | No (override root with `PI_BRO_AGY_DIR`) |
| Private Bro sidecars (`simplify`, `show`, `overthink`, `advisor-steer`) | `~/.pi/agent/bro-agy/sessions/<conversationId>.jsonl` (`0600`) | No (never modifies Antigravity transcripts or Pi sessions) |
| Hook-tracked live sessions | `~/.pi/agent/bro-agy/sessions/live/<conversationId>.json` (`0600`) | No (pruned after 24h or dead host PID) |
| `agy-bro show` HTML viewer | `<tmpdir>/pi-bro-<uid>/bro-show-<session>.html` | No (offline CSP-guarded local file) |

Plugin install and `--link-bin` destinations also respect `AGY_CONFIG_DIR` (default `~/.gemini/config`) and `AGY_BIN_DIR` (default `~/.local/bin`).

## Uninstall

```sh
agy-bro uninstall [--link-bin] [--force]
```

Pass `--link-bin` if you linked `~/.local/bin/agy-bro`. Ownership of both the plugin install and `--link-bin` symlink is verified before deleting either unless `--force` is passed.
