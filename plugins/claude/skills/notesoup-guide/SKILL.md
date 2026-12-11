---
name: notesoup-guide
description: How notesoup's `notes_*` and `history_*` tools fit together — note addresses and notebooks, finding things again, and saving recovery state. Use when the context-window protocol is missing or unclear, or when unsure where a note belongs or how to find something again.
---

# Notesoup Guide

Two stores outlive the context window. Anything in neither is lost when the window ends or is wiped.

- **Notes** (`notes_*`) — what you choose to keep. Plain markdown, written on purpose.
- **History** (`history_*`) — recorded messages, tool calls and summaries. Current session by default; other local sessions/harnesses through `session`. Read-only.

Each tool's own description covers its parameters and paging. This guide covers what the descriptions cannot: where notes belong, and how the tools work together.

## Addresses

The address decides who a note belongs to and how long it lasts.

| Address | Note | Keep there |
| --- | --- | --- |
| `<path>`, no `@` | session note | current task state and loose ends; gone with the session |
| `@project/<path>` | project note | decisions and constraints future work must respect |
| `@human/<path>` | human note | how to work with this human, across projects |
| `@self/<path>` | self note | your reminders; yours alone if you have a name, shared by everyone nameless |
| `@model/<path>` | model note | what applies to this model only |
| `@projects/<name>/<path>` | named project, read-only | discover names and root paths with `notes_list` glob `@projects/*/**` |
| `@sessions/<id>/<path>` | named session, read-only | recover earlier task state; discover with glob `@sessions/*/**` |

When notes conflict, the one most relevant to what you're doing applies. If that doesn't settle it, judge the case.

Any other `@` prefix is refused. A path is relative and `/`-separated, with no empty, `.` or `..` segments.

`@` addresses are not file paths: never pass them to file tools like `read`, `write`, `edit`, or `bash`. That creates a stray directory instead of a note.

`CHEATSHEET.md` at each notebook's root is the default-pinned page you wake up with; absent or crumpled pages are skipped. Set `pinned`, `readonly`, and `description` through `notes_write`/`notes_update` or frontmatter. Explicit `pinned:false` unpins even a default page; each page carries a character budget (4096 chars for root `CHEATSHEET.md`, 8192 chars for ordinary notes; overridable in frontmatter). Overflow on body budget or an oversized description warns but still saves; boot truncates over-budget pinned bodies and oversized descriptions. `readonly:true` is a soft lock, not security; explicitly set `readonly:false` to unlock, alone or alongside your changes. Keep `CHEATSHEET.md` compact with short bullets. Give each durable note a short one-line `description`: boot lists every notebook's unpinned pages newest first as address, age, and description, so it is the only index. Do not create empty pages.

Keep notes focused on what is true now; if a piece of past context still matters (such as why an approach was ruled out), keep only a brief summary rather than a blow-by-blow log. Crumple notes that are no longer true; a stale note is worse than none.

## Finding things again

### Notes

In `notes_list`, omit `glob` for this session and the current shared notebooks. Use `**` for all notebooks or `@sessions/*/**` for all sessions.

- **A note**: add `glob` to narrow where `notes_list` looks, and `query` if you remember a phrase. Then use `notes_read` with the address and, for a match, its `offset_chars`.
- **Older notes**: when `notes_list` ends with `→ older: {…}`, call it again with that object to see older matches. Continue until the line is gone.
### Shared search and read conventions

Queries look for literal text, ignoring case. A list of phrases matches any one of them by default (`match: "all"` in `history_search` requires every phrase in the same event).

List and search tools report omissions and partial previews. A truncated result is not the whole
record.

Read offsets count characters relative to the body or event document, not the
presentation header.

Continue an incomplete read at the offset named in its trailing notice. A concurrent edit can
change a note's offsets.

All shared tools return text. On supported hosts, `notes_read` also returns the note body
`text` without presentation markers, plus `next_offset_chars`, metadata and warnings.

When carrying a reference into another window, save its full address or event identity, not just
a quotation; you can retrieve the text again.

### History

- **List sessions**: `history_sessions({ cwd: "." })` lists local sessions (most recently updated first) with their working directory, visible event count, activity span, and one representative event per session. Omit `session` for `*`, or narrow with `session` (such as `"pi:*"`), `cwd` (`.` for current project, path prefix, or substring), `roles`, `since` / `until`, and `cursor`.
- **Browse a known timeline**: `history_list({ before: 190 })` browses one session in ascending seq order using exclusive integer `after` / `before` bounds (see the boot window tree for earlier windows) and optional ISO 8601 `since` / `until`. With `after` (or `since` alone) you page forward; otherwise take the newest events. Follow the `→ older` / `→ newer` and `→ expand` recipes.
- **Find a passage**: `history_search({ query: "remembered phrase", context: 1 })` searches all roles in the current session, one named session, or a wildcard such as `session: "*"`. Pass a list of terms with `match: "all"` to require every term in the same event (or default `match: "any"` for any term). Filter sessions with `cwd`, `roles`, `max_matches_per_session` (defaults to 5 on wildcards), and ISO 8601 `since` / `until`, and follow `→ older` / `→ newer` cursor recipes to page further.
- **Target one session**: `history_list`, `history_search`, and `history_read` target the current session when `session` is omitted, or accept an ID/prefix optionally qualified with `pi:`, `claude:`, `codex:` or `dsh:`. If ambiguous, pass a longer or qualified ID. DSH sessions are available only from DSH.
- **Open a passage**: `history_read({ seq: 42 })` reads one event. If a session heading is shown above the event, include the full session ID; if `offset_chars` is shown on the preview header, pass it as `offset_chars`. Follow the continuation to read more.

Save the seq and full session ID together when carrying a cross-session reference into another window. An empty search is not proof an event never happened: wildcard searches skip sessions that cannot be read.

## Saving recovery state

Before a long or risky step, or when room runs low, keep session notes named for what they hold (not `current.md`) and rewrite them in place with short sections and bullets instead of starting new ones or appending a timeline. Skip standing rules already in `@project`/`@human`/`@self`/`@model` and commit details git can show; record only the live delta:

- current status, blockers, and the next action
- what the human decided (in their words)
- what failed, and why
- where half-done work and unrecorded findings live (branches, worktrees, scratch paths, drafts, running tasks, key facts not saved elsewhere)
- skills, notes, files, or already-found history seqs to reopen

`get_context_remaining` reports the room left. `empty_brain` starts a fresh window, so save the note first.

## When a tool is missing or refuses

A refusal displays `error: <code>: <message>`; read the message before retrying. `notes_read` also supplies `{ error, code }` where structured results are available.

If a `notes_*` or `history_*` tool is absent or fails at the host level, do not imitate it: no filesystem tools on `@` addresses, and no reading or editing note storage or session files directly. Use the tools that remain, tell the human which one is missing, and keep essential state in the reply.
