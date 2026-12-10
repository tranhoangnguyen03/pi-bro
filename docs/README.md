# Pi-bro documentation

Start with what you want to do. The [README](../README.md) gives the quick overview, install, and privacy summary.

## Start here

- [Getting started](getting-started.md) — install (or try with `pi -e`), verify setup, and run your first 3 workflows.
- [Choose by your current need](feature-map.md) — pick the right Bro workflow by intent, with handoff and state rules.
- [Command lookup](reference/commands.md#commands) — full command syntax.

## Core workflows

- **Understand fast:** [Simplify replies, text, files, or webpages](features/explain.md#explanation-modes) and [visualize recent turns with Show](features/show.md#bro-show).
- **Think on the side:** [Ask a private side question (BTW)](features/btw.md#bro-btw-side-conversation) or [get grilled on a decision (Grill Me)](features/grill-me.md).
- **Catch blind spots:** [Get a quiet second look (Overthink)](features/overthink.md) or [give your agent an independent second opinion (Advisor)](features/advisor.md#bro-advisor).

## More workflows

- [Improve a task before sending it (Elevate)](features/elevate.md) — surface missing expert considerations and rewrite your assignment.
- [Investigate a GitHub PR (Guided Review)](features/guided-review.md) — explanation, ranked findings with source evidence, and saved private questions.
- [Document a repository's architecture](features/architecture.md) — source-backed Markdown, diagrams, and an offline HTML map under `docs/architecture/`.
- [Remember personal context (Remember Me)](features/remember-me.md) — approved short memories with expandable background and the read-only `about_user` tool.
- [Edit, preview, and copy Markdown](features/copy.md) — a model-free scratch editor for the last reply.

## Setup, privacy, and troubleshooting

- [Choose backend, model, and preferences](reference/settings.md#settings).
- [Check your setup](reference/troubleshooting.md#check-your-setup) and [troubleshoot limits](reference/troubleshooting.md#troubleshooting-and-current-limits).
- [See exactly what Bro sends and can access](reference/data-and-permissions.md#backends-access-and-retention) — backend permissions, retention, and [privacy](reference/data-and-permissions.md#privacy-and-safety).
- [PiG compatibility](pig-compatibility.md) — experimental host support.
- [Antigravity (`agy-bro`)](antigravity.md) — standalone CLI TUI and Antigravity plugin (`about_user` + `bro_advisor`).

## For contributors

- [Contributing](https://github.com/tranhoangnguyen03/pi-bro/blob/main/CONTRIBUTING.md), [code map](https://github.com/tranhoangnguyen03/pi-bro/blob/main/docs/DEVELOPMENT.md), [manual testing](https://github.com/tranhoangnguyen03/pi-bro/blob/main/docs/TESTING.md), and [security reports](https://github.com/tranhoangnguyen03/pi-bro/blob/main/SECURITY.md).
- [Presentation standard](https://github.com/tranhoangnguyen03/pi-bro/blob/main/docs/PUBLIC-PRESENTATION.md), [test evidence](https://github.com/tranhoangnguyen03/pi-bro/blob/main/docs/test-consolidation.md), [prompt benchmarks](https://github.com/tranhoangnguyen03/pi-bro/tree/main/benchmark), and [historical plans](https://github.com/tranhoangnguyen03/pi-bro/tree/main/docs/plans).

The topic pages and references above document shipped behavior. [Old user-guide links](user-guide.md) still work as pointers. Historical plans may describe work that did not ship.
