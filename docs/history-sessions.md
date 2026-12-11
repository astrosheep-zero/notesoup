# Cross-session history

History tools inspect local sessions without switching sessions or changing them.

## List sessions

```js
history_sessions({}) // Recent sessions across all harnesses
history_sessions({ cwd: ".", limit: 20 }) // Sessions in the current working directory
history_sessions({ session: "pi:*", cwd: "keiyaku", since: "2026-10-01" })
```

`history_sessions` lists local sessions by file update time, newest first (or oldest first when `since` is set without `until`). The cursor follows this same order; `since` / `until` filter the events inside each session, not its file timestamp. Each entry prints `=== session <harness>:<full-id> ===`, a metadata line with `cwd`, visible event count, and activity timestamp span, plus one representative event (preferring the first visible user prompt, then the latest assistant event, then the latest visible event; with `roles`, the latest matching event).

- Omit `session` for `*`, or pass a pattern (`pi:*`, `claude:prefix*`) or single ID/prefix.
- `cwd` filters by working directory: `.` matches the current workspace directory (and subdirectories), an absolute or `~/...` path matches that directory prefix, and any other string matches case-insensitively as a substring.
- Follow `→ older` or `→ newer` (`cursor`) to page through additional sessions.

## Browse one timeline

```js
history_list({ before: 190, limit: 20 })
history_list({ session: "claude:target-prefix", after: 0 })
```

Omit `session` for the current session, or pass one session ID or unique prefix (wildcards are refused; use `history_sessions` or `history_search`). Use exclusive integer seqs for `after` / `before` (`after: 0` starts at the beginning) and optional ISO 8601 `since` / `until`. Without `after` (or `since` alone), the newest eligible events are returned in ascending seq order. Omit `roles` to fold consecutive `tool` / `context` runs, and follow `→ expand`, `→ older`, and `→ newer` recipes.

## Find passages

```js
history_search({ query: "deployment", context: 1 })
history_search({ session: "*", cwd: ".", query: ["deployment", "rollback"], match: "all" })
history_search({ session: "codex:*", query: "migration", roles: ["tool"], since: "2026-10-01", context: 1 })
```

- `query` is required, matching literal text case-insensitively; an empty query returns no matches. For a list of terms, `match: "any"` (default) matches events containing at least one term, while `match: "all"` requires every term in the same event.
- All roles are searched by default, including tool arguments and output. Previews include leading context before the match when space permits, and report `offset_chars` aligned to the preview start.
- `cwd` filters sessions by working directory using the same `.` / path-prefix / substring rules as `history_sessions`.
- `max_matches_per_session` bounds how many hits a single session can contribute (defaulting to 5 on wildcard searches so one noisy session does not crowd out others). When a session has additional matches omitted by the cap, a hint appears below its block.
- `context: N` adds up to N neighboring visible events on either side of a hit, even outside the hit's filters. Neighbors are marked `search context` and don't count toward `limit`.
- `since` and `until` are exclusive ISO 8601 times (local time without an offset). Untimed events are excluded by time bounds. Results are grouped by session (showing `cwd` when recorded), with seqs ascending inside each group. Follow `→ older` or `→ newer` (`cursor`) to page through more matches.

## Read one event

```js
history_read({ session: "claude:full-session-id", seq: 42, offset_chars: 120 })
```

An explicit session is shown as `=== session <harness>:<full-id> ===` above rows. Copy that full ID and the event's seq into `history_read`. If a preview header shows ` | offset_chars N`, pass `offset_chars: N` to open that exact slice; a shortened preview ends with ` [truncated]`. Follow the trailing continuation to read further. Without a session heading, omit `session` to read the current session. Seqs are local to a session.

All four tools accept a full ID or unique prefix, optionally qualified by `pi:`, `claude:`, `codex:` or `dsh:`. Exact IDs take precedence over prefixes; unqualified IDs check the current harness first. `history_list` and `history_read` reject wildcards. All four tools return plain text bounded to 32 KiB including notices and footers.

## Local discovery and limits

| Harness | Default source | Selection/decoding |
| --- | --- | --- |
| Pi | `~/.pi/agent/sessions/<workspace>/<timestamp>_<id>.jsonl` | Current session uses the native active branch. Offline current-format files follow persisted parent links from the last tree entry, preserving append seqs and inactive-branch holes. |
| Claude | `~/.claude/projects/<project>/<id>.jsonl` | The current session still requires its live, confirmed append head. Offline files account for logical compact links, prefer non-attachment graph leaves when available, and select the last remaining leaf in transcript order. Only that leaf's confirmed ancestors are exposed; a graph with no leaves still refuses. |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-...-<threadId>.jsonl(.zst)` | The same structural rollout/lineage decoder as current-session history; compressed files need Node >=22.15. Root `session_id` is not a child thread ID. |
| DSH | `ctx.sessionQuery.listSessions()` / `readSession(id)` | Available inside DSH only, over its live-preferred local session corpus. Other hosts cannot discover DSH files themselves. |

Filesystem discovery does not follow directory symlinks or recurse into Claude subagent stores. Missing roots are empty. Repeated native files for one qualified ID produce one descriptor (newest modified); the current live binding wins over its on-disk descriptor. Discovery and decoding never mutate transcript bytes or modification times. Unsupported/corrupt or unreadable selected transcripts return `history_unavailable` naming the session for single-session calls. Wildcard searches and session listings skip individual sessions that cannot load; an empty wildcard result is not proof that an event never happened. A gap in Claude history appears as a notice (on wildcard queries, only for sessions included on the returned page); it does not change event text or read offsets.

The default roots respect `PI_CODING_AGENT_DIR` (Pi agent directory), `CLAUDE_CONFIG_DIR` (Claude config directory), and `CODEX_HOME` (Codex home). For direct root overrides use absolute paths in `NOTESOUP_HISTORY_PI_ROOT`, `NOTESOUP_HISTORY_CLAUDE_ROOT`, and `NOTESOUP_HISTORY_CODEX_ROOT`; these name the **sessions**, **projects**, and **sessions** directories respectively, not notes storage. `NOTESOUP_HOME` only changes notes.

## Derived local cache

Unchanged offline transcripts are indexed on demand in a disposable local cache so repeated session listings, full-text searches, timelines, and single-event reads do not re-parse large transcripts. Any change to a transcript or its source lineage invalidates its cached entry automatically, and live sessions are always read directly. If the cache is absent or unavailable, tools fall back seamlessly to reading transcripts directly.
