# Choose Bro by what you need

Run any Bro workflow directly—there are no global modes to switch between. Bare `/bro` opens Simplify and shows the saved result (or help if empty) without making a model call.

| I need to… | Workflow | What I get |
| --- | --- | --- |
| **Understand fast:** make sense of a reply, file, URL, or discussion | Simplify (`/bro`, `/bro simplify`) | A plain-language explanation of one source at a time |
| Visualize recent turns as interactive diagrams | `/bro show` | Browser-first interactive visuals (any Mermaid, SVG, HTML/CSS) with iterative follow-ups and a terminal summary |
| Understand a repository's structure | `/bro architecture` | Source-backed Markdown docs, diagrams, and an offline HTML map in `docs/architecture/` |
| **Think on the side:** ask a private side question | `/bro btw` | A private side conversation seeded with recent context |
| Stress-test a proposal or form a decision | `/bro grill-me` | Focused one-question-at-a-time interview and optional decision brief |
| **Catch blind spots:** get a quiet second look on settled work | `/bro overthink` | One actionable private alert with inspectable source evidence |
| Give the agent an independent second opinion | `bro_advisor` (agent tool) | A fresh backend review returned to the agent as a tool result |
| Review a GitHub PR | `/bro guided-review` | PR explanation, ranked findings with source evidence, and saved private questions |
| **Guide the agent:** sharpen the next task | `/bro elevate` | Missing expert considerations and a revised request to copy, edit, and submit |
| Remember lasting personal facts or rules | `/bro remember-me` | Approved memories readable by agents via the read-only `about_user` tool |
| Shape the advisor's priorities | `/bro advisor-steer` | Saved session steering for `bro_advisor` |
| Set shared answer style | `/bro preferences` | Persistent style preferences across Bro's human-facing workflows |

`/bro copy` is a model-free Markdown scratch editor for the last reply; `/bro config`, `/bro doctor`, and `/bro help` are setup and support controls. BTW can serve any need, with exploration as its primary role. Overthink uses the active Pi model; Advisor uses an independent backend.

## Shared habits across workflows

- **Copy, never auto-insert.** Native Pi `/copy` copies immediately; `/bro copy` lets you edit and preview the last reply before copying. Bro never edits your Pi draft, submits a message, or posts to GitHub—you decide where to paste and when to submit. BTW supports `/copy` and `/copy-all`; Grill Me copies its latest reply or brief; Elevate copies a revised task; Guided Review copies findings.
- **Session resume.** Simplify's latest result, BTW, and Grill Me restore from private Pi session entries across reload, restart, resume, and `/tree`. Guided Review, Remember Me, and advisor steering persist in their own durable files.
- **Clear / Reset / Delete.** Each workflow manages its own state: BTW resets its thread (`/clear`), Grill Me starts a new interview, Guided Review deletes a chosen saved review (`/bro guided-review delete`), and Remember Me deletes a named approved memory.
- **Retry / Regenerate.** Reruns a step without silently discarding prior accepted work. In Guided Review, regenerating reuses the captured PR source, while updating fetches fresh PR source.

## Privacy and context boundary

Private Bro workflows stay out of Pi's model context unless you paste and send their output. Only `bro_advisor` and `about_user` return results directly to the main agent as tool outputs. See [Backends: access and retention](reference/data-and-permissions.md#backends-access-and-retention) for exact permissions—prompt instructions alone do not enforce access limits.
