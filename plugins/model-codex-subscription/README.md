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

## Zero config: automatic detection

Just run `codex login` once. If a Codex login exists (`$CODEX_HOME/auth.json` or
`~/.codex/auth.json`, including `%USERPROFILE%\.codex\auth.json` on Windows), the
daemon automatically registers the provider and a `modelSource` that calls
`/codex/models`, so every model the ChatGPT account can access (e.g. `gpt-5.6-sol`,
`gpt-6-sol`, `gpt-6-luna`) appears in `/model` and runs on subscription quota. No
`settings.toml` edit and no `api_key` are needed; even a brand-new install skips the
first-run setup wizard and starts on a default Codex model (switch any time in
`/model`). Names are normalized to dashes
(`gpt-5.6-sol` → `gpt-5-6-sol`) while the original slug is sent on the wire. A chosen
model is persisted as a virtual `provider = "codex"` + model id and resolves on restart.
Discovery fails soft (expired/offline auth yields no entries and never blocks startup);
without an auth file the integration is not registered at all.

## Optional: pin a default in settings.toml

Add this only to force the default model or override `auth_file`/`base_url`:

```toml
[models.codex]
plugin = "model-codex-subscription"
model = "gpt-5.6-sol"   # any slug from /codex/models

[selected_model]
name = "codex"
```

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
