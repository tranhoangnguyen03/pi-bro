---
name: bro-advisor
description: Consult an independent backend model via `bro_advisor` when the user requests a second opinion or when checking real uncertainty or risky changes.
---

# Bro Advisor (`bro_advisor`)

Use the `bro_advisor` MCP tool to consult a fresh, independent advisor backend process on the current task.

## When to call
- The user asks for an independent second opinion, critique, or review from `bro_advisor`.
- You hit genuine architectural uncertainty, tricky edge cases, or a high-stakes change where an independent check could catch a costly error.
- Skip for routine steps where the answer is already clear.

## How to call & boundaries
- Pass an optional focused `question` parameter (leave unset for a general review of the current state).
- Do **not** summarize the conversation or list files first—Bro automatically captures the current Antigravity transcript (up to 120,000 characters) plus any user-configured durable/session advisor steering (`~/.pi/agent/bro-advisor.md` and `agy-bro advisor-steer`) and sends them to the configured advisor provider.
- **Permissions are auto-approved:** `bro_advisor` spawns the advisor with real workspace tool access (`workspace-full`). It is instructed to return advice and leave edits to you, but that is a behavioral prompt instruction—not an enforced sandbox boundary. Verify its findings yourself before acting or reporting them as checked facts.
