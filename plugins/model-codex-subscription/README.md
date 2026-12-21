# @unagent/plugin-model-codex-subscription

Use a **ChatGPT Plus/Pro/Team Codex subscription** as an unAgent model provider.
It reuses the official Codex CLI login (`~/.codex/auth.json` on macOS/Linux,
`%USERPROFILE%\.codex\auth.json` on Windows, or `$CODEX_HOME/auth.json`) and
refreshes the OAuth token with the public Codex client id. Requests go to the
Codex subscription backend (`https://chatgpt.com/backend-api/codex/responses`),
so usage counts against the **subscription quota**, not OpenAI API credits.

## Prerequisite

Install the Codex CLI and log in once:

```sh
codex login
```

## settings.toml

```toml
[models.codex]
plugin = "model-codex-subscription"
model = "gpt-5.6-sol"   # run `codex` model catalog or GET /codex/models

[selected_model]
name = "codex"
```

Then `unagent`/`pnpm tui` can switch to `codex` via `/model`. No `api_key` is
needed.

## All models / discovery

When a `model-codex-subscription` entry is configured, the daemon also registers a
`modelSource` that calls `/codex/models` and lists every model the ChatGPT account can
access (e.g. `gpt-5.6-sol`, `gpt-6-sol`, `gpt-6-luna`). They appear in `/model` and are
refreshed when the list is reopened; names are normalized to dashes (`gpt-5.6-sol` →
`gpt-5-6-sol`) while the original slug is sent on the wire. Discovery fails soft (an
expired/offline subscription yields no extra entries and never blocks startup).

## Optional keys

- `auth_file`: explicit path to `auth.json` (defaults to `$CODEX_HOME/auth.json` or `~/.codex/auth.json`).
- `base_url`: override the Codex backend base URL.
- `reasoning_effort`: e.g. `low`/`medium`/`high` (sent as `reasoning.effort`).
- `originator`: request `originator` header (default `codex_cli_rs`).

Refreshed tokens are atomically written back to `auth.json` so the Codex CLI and
unAgent stay in sync; write-back failures are ignored (the in-memory token still works).

## Notes

This is a non-official integration against the Codex subscription backend, the
same approach used by Pi (`@earendil-works/pi-ai`). Endpoints/model ids may change.
Only the Codex subscription is supported; Claude is not included.
