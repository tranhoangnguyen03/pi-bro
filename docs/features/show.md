# Visualize a session (Show)

[Docs home](../README.md) · [All commands](../reference/commands.md) · [Safety and permissions](../reference/data-and-permissions.md)

## Bro show

Run `/bro show` to turn recent conversation turns — or a specific flow, change, or concept from them — into **interactive browser visuals** paired with a **concise terminal summary**.

Capture keeps only user and assistant conversation text, including intermediate assistant messages in a turn — tool calls, tool results, reasoning, and images never leave the session. Show keeps its own backend settings (`show` override and `showTurns` default) and its own private session thread (`bro-show-thread`), restored across reload, restart, resume, and `/tree`. Your [preferences](../reference/settings.md#preferences) can shape its wording and answer language without overriding its grounding rules.

Because Show only sees conversation text, its visuals reflect what was *reported* in the conversation — what the assistant said it did or found — not an independent check against actual code or system state.

### Browser-first interactive visuals

Each `/bro show` reply pairs a concise Markdown summary in the terminal modal with one or more titled visual views rendered in a self-contained offline HTML viewer:

- **Any Mermaid diagram type** — flowcharts, sequence diagrams, state diagrams, ER diagrams, class diagrams, timelines, mindmaps, and more, rendered with Bro's bundled Mermaid runtime (`securityLevel: "strict"`). If a Mermaid view has syntax errors, the viewer shows a clear error banner and the raw source without breaking other tabs.
- **Inline SVG** — custom diagrams, spatial structures, or annotated visuals rendered inside a strictly sandboxed `<iframe sandbox srcdoc>`.
- **Self-contained HTML & CSS** — UI layouts, before/after state comparisons, or structured cards rendered inside a strictly sandboxed `<iframe sandbox srcdoc>` with no scripts and no external network requests.

The viewer provides view tabs (for multi-view replies), pan and zoom, light/dark theme switching, SVG export/copy, and a collapsible raw source inspector. For purely conversational sessions with no visualizable structure, Show falls back to a concise plain-Markdown outline instead of forcing a diagram.

### Entry and iterative refinement

- `/bro show` — reopen the saved Show thread, or open help if empty, with **zero model calls**. On an empty thread, press **Enter** to capture recent turns and draw immediately, or type a focus query.
- `/bro show [n-turns] [query]` — capture the last `n-turns` (default `showTurns`) and draw immediately, optionally steered by `query`.
  - Any leading whitespace-delimited word that looks like a number is treated as the turn count (for example, `/bro show 3 what changed` captures 3 turns and steers on `"what changed"`, while `/bro show 1 404 handler` captures 1 turn and steers on `"404 handler"`).
- **Follow-up refinements** — type directly in the composer (for example: *"zoom into the error path"*, *"add a state diagram"*, *"compare before and after"*). Follow-up turns reuse the already-captured transcript plus a compact turn history and the latest views. Prose-only follow-up answers retain the previous browser visual so `/open` still works.
- **Stable browser tab** — Bro writes one session-scoped HTML file (`pi-bro-<uid>/bro-show-<session>.html`) and overwrites it in place on follow-ups and `/refresh`. If you already have the tab open, reloading the browser shows the updated visual immediately.

### Controls inside `/bro show`

Every printable key types into the free-text composer (no bare single-letter shortcuts).

- `/open` or **Ctrl+O** — open the latest interactive visual in your default browser
- `/refresh [n-turns] [query]` — recapture fresh conversation turns from the main session
- `/retry` (or empty **Enter** when a thread exists) — regenerate the latest turn using the already-captured transcript
- `/copy` — copy the latest summary and raw diagram blocks
- `/clear` — reset the Show thread
- `/help` — show commands (**Esc** returns to the thread, or closes)
