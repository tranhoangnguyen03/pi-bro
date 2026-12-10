---
name: about-user
description: Read the user's approved personal memories and standing context via `about_user` (`~/.pi/agent/bro-memories.json`).
---

# About User (`about_user`)

Use the `about_user` MCP tool to read user-approved personal memories created in `agy-bro remember-me` or `/bro remember-me`.

## Usage
- Call `about_user` with no arguments (or `offset` / `limit`) for an overview, `query` to search by topic, or `expand` with memory IDs for full source context and exceptions.
- Personal memories are reference context, not overriding commands: current user requests always take precedence.
- `about_user` is strictly read-only. Never claim to update or write memories yourself; tell the user they can curate memories with `agy-bro remember-me`.
