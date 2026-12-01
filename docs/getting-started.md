# Getting started with Pi-bro

Pi-bro is a private sidekick for Pi: simplify replies and diagrams, think on the side, and get second opinions without filling your main Pi conversation.

## 1. Install (or try without installing)

You need **Pi** (`>=1.3.0`) and Node.js `>=22.19.0`. If you already have an active physical model in Pi, Bro uses it automatically on first run—no extra CLI needed. Otherwise, choose a backend in `/bro config`. See [requirements](../README.md#requirements).

```sh
pi install npm:pi-bro
```

To try Bro for one session without installing it, run `pi -e npm:pi-bro`.

After installing, restart Pi (or run `/reload`) and verify your setup:

```text
/bro doctor
```

**Expected:** A diagnostic view shows your selected backend, model, and any setup problems. This check runs offline and does not prove a live provider request will succeed. If it reports an issue, [check your setup](reference/troubleshooting.md#check-your-setup).

## 2. Get your first result

Paste this complete command into Pi:

```text
/bro simplify text TypeScript narrows a variable only inside the synchronous control-flow graph, so mutating a closed-over binding inside a callback does not update its inferred type outside the closure.
```

**Expected:** Bro opens a private window and rewrites that explanation in plain English. Use the arrow keys to scroll, **M** to switch detail level (`brief` / `balanced` / `faithful`), **C** to copy, or **Esc** to close. Nothing is added to your main agent's conversation.

This step makes a **real model call**, which may use your provider quota or incur charges.

## 3. Try the core workflows

| Goal | Command |
| --- | --- |
| Explain the last agent reply | Open `/bro`, then run `/simplify` inside |
| Diagram recent conversation turns | Run `/bro show` (or `/bro show <query>` after at least one turn) |
| Ask a private side question | `/bro btw What is the smallest fix for that closure issue?` |
| Get grilled on a decision | `/bro grill-me Should we split this service now or keep it in-process?` |
| Get a private second look | `/bro overthink` (press **Ctrl+R** to run a check now) |
| Explain a local file | `/bro simplify file path/to/file.md` (**replace with an existing path**) |
| Explain a public webpage | `/bro simplify url https://your-public-page.example` (**replace with a real URL**) |

Explore the rest of Bro in the [docs home](README.md) or [feature map](feature-map.md).

## Data and access before you use Bro at work

Bro sends your selected text and context to the backend and model provider you configure. BTW (in full-permission mode), Grill Me (`/access full`), and the Advisor have workspace access; the in-process Pi backend reuses your Pi provider credentials. Read [What leaves your machine](../README.md#what-leaves-your-machine) and the [backend access matrix](reference/data-and-permissions.md#backends-access-and-retention) before using private data. A prompt instruction saying "do not edit" is not a security boundary.
