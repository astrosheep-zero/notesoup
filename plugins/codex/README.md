# notesoup for Codex

Native model-context boot, notes and history for Codex. Validated against real root and independent child turns on Codex 0.171.0. Rollout support is shape-checked, not pinned to a CLI version.

Build, add the checkout as a marketplace, and install the native plugin:

```sh
npm ci && npm run build
codex plugin marketplace add /absolute/path/to/notesoup
codex plugin add notesoup@notesoup
```

Review and trust the notesoup hooks and MCP tool permissions in Codex. Merge the native feature configuration into your existing `config.toml`:

```toml
[features]
context_management = false
retain_client_developer_messages = false

[features.token_budget]
enabled = true
use_history_notes_extension = false
```

Root and child first-turn hooks inject their respective boots before any tool call. Native `new_context` and `get_context_remaining` stay Codex's own tools. Child post-compact recovery is not supported by the native hook contract: save a handoff and start a new child instead.

Requires Node >=22.15 for compressed rollouts. See [docs/codex.md](../../docs/codex.md) for installation, identity rules, test coverage and limits.
