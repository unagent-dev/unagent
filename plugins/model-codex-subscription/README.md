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
`/model`). The menu shows the provider bracket and the endpoint's raw id, for example
`[codex] gpt-5.6-sol`; the stable directory key is `codex/gpt-5.6-sol`, and the original
slug is sent on the wire. Discovery also maps the account's `supported_reasoning_levels`
into `/model` effort choices. Requests ask Codex for `reasoning.summary = "auto"` so
streamed reasoning summaries are visible; the backend's full encrypted reasoning is not
exposed as text. Provider-qualified keys keep the same raw id from another provider
as a separate selectable model. Older session logs that stored normalized names
like `gpt-5-6-sol` require a unique match on the recorded provider to resume.
A chosen model is persisted as a virtual
`provider = "codex"` + model id and resolves on restart.
Discovery fails soft (expired/offline auth yields no entries and never blocks startup);
without an auth file the integration is not registered at all. It can run alongside
HTTP `/models` discovery: the daemon merges both catalogs into `/model`.

## Opt out of automatic detection

Set `[codex] auto_detect = false` in `settings.toml` to ignore a local Codex
login entirely: no provider is injected and the account catalog is not probed,
even when `auth.json` exists. Explicit `[models.codex]` and `[providers.codex]`
tables still work. A `[codex]` table accepts only the boolean `auto_detect`
key; unknown keys or non-boolean values are rejected as `config_invalid`.

A selection an older build persisted as `[selected_model] provider = "codex"`
keeps resolving to the built-in Codex endpoint after opting out (selection
resolution only; it does not re-enable login discovery), so the daemon does not
fall back to setup mode.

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

## Prompt cache

Each unAgent session uses its stable session id as the Codex `prompt_cache_key`
and sends the same value in `session-id` and `thread-id` headers. This matches the
official Codex CLI's session-derived cache affinity and survives resume. The
request remains stateless (`store: false`); that does not disable provider-side
prefix caching.

A response that explicitly reports `input_tokens_details.cached_tokens: 0` is a
real zero-hit request and is included in the TUI cache-rate denominator. If the
backend omits cache details entirely, unAgent keeps showing `cache n/a` rather
than reporting a misleading `0%`.

## Notes

This is a non-official integration against the Codex subscription backend, the
same approach used by Pi (`@earendil-works/pi-ai`). Endpoints/model ids may change.
Only the Codex subscription is supported; Claude is not included.
