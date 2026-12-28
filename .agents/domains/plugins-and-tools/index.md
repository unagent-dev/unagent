# Plugins and tools

Scope: every workspace package under `plugins/*` and the plugin runtime contract that wires their tools, commands, services, prompts and hooks into the daemon/kernel. The default built-in wiring lives in `apps/daemon/src/profile.ts`.

## Plugin contract

The identity helper and shape live in `packages/contracts/src/plugin.ts` (`definePlugin`, `PluginDefinition<C>`, `PluginContext`, `Services`, `ServiceKey`).

- `definePlugin({...})` only preserves the config type; a plugin needs `name`, `resolveConfig(raw)` and `apply(ctx, config)`.
- `resolveConfig` validates untrusted/raw config and fills defaults. Use the `configObject`, `configEnum`, `configString`, `configNumber` helpers from `@unagent/contracts` and throw `HarnessError('config_invalid', ...)` on bad input.
- `provides` declares `Services` keys the plugin implements; `inject` declares keys that must exist first. Activation is topologically ordered by service key in `packages/kernel/src/host/plugin-host.ts` (`loadPlugins`, `order`). Missing providers fail with `plugin_missing_dependency`, cycles with `plugin_cycle`, duplicate providers with `plugin_duplicate_service`.
- In `apply`, call `ctx.provide(key, impl)`, `ctx.get(key)`, or `ctx.tryGet(key)`. Available service keys are the `Services` interface in `packages/contracts/src/plugin.ts` (`tools`, `commands`, `model`, `store`, `approver`, `workspace`, `prompt`, `mcp`, `pluginStore`, `pluginRunner`, and others).
- Registries return disposers. Register through `ctx.effect(() => ctx.get('tools').register(tool))` or the equivalent `commands` registry; effects are undone on unload, and a failed activation rolls already-active plugins back in reverse order.
- `PluginContext` also offers:
  - `section(build)`: append a dynamic system-prompt section per request.
  - `hook('tool/execute', handler)`: waterfall hook; call `next` or short-circuit.
  - `stage('tool/before-approval' | 'tool/after-execute', handler)`: fixed pipeline gates; approval gates can only tighten.
  - `on('session/event', listener)`: isolated observer.
- Tools are `ToolDefinition` objects (input JSON schema, annotations such as `readOnly`, `execute`) from `@unagent/contracts`; `plugins/tools-plan/src/index.ts` is a compact registration example.
- Optional definition fields: `description` (shown for runtime-loadable plugins), `events` + `recover` for plugin-owned session events, and `modelEffortLevels`.

## Built-in daemon profile

`apps/daemon/src/profile.ts` is the built-in wiring point.

- `BUILTIN_PLUGINS` maps profile names (e.g. `'tools-fs'`, `'plugin-runner-node'`) to plugin factories. Add a new built-in here.
- `defaultProfile(dataDir, settings)` returns the ordered `PluginEntry[]` used by the settings-based daemon (`apps/daemon/src/main.ts` calls it unless `--profile` is passed). Order still must satisfy `inject`; comments mark deliberate ordering such as `mcp-client` before `packages-local`.
- The model plugin is not a fixed entry: `mainModel(settings)` looks up `selectedModel(settings).plugin` in `BUILTIN_PLUGINS`, so `model-anthropic` / `model-openai-compat` activate through `[selected_model]` / `[models.x]`.
- `context-default` and `approval-auto` are in `BUILTIN_PLUGINS` but absent from `defaultProfile`: `compaction` provides `context`, and `approval-client` is the default approver. `approval-auto` exists for tests/trusted automation policies.
- Operator-authored profiles load via `loadProfileFile` (`apps/daemon/src/profile.ts`) and the daemon `--profile <file>` flag (`apps/daemon/src/main.ts`). JSON shape: `{ "plugins": [{ "use": "./my-plugin.ts", "config": {} }] }`. A non-built-in `use` must start with `.` or `/`, resolves relative to the profile file, and must default-export a `PluginDefinition`. This is trusted operator code, distinct from model-written runtime plugins.

## Dependency boundaries

Enforced by `scripts/check-deps.ts` (`pnpm check:deps`) and `rslint.config.ts` (`pnpm lint`):

- Plugin runtime `dependencies` may contain `@unagent/contracts` (`workspace:*`) and genuine third-party packages only. Existing third-party examples: `ajv` (`plugins/validator-ajv`), `@anthropic-ai/sdk` (`plugins/model-anthropic`), `@modelcontextprotocol/sdk` (`plugins/mcp-client`).
- Package manifests must not depend on `@unagent/kernel` or any `@unagent/plugin-*`; `check-deps.ts` fails on those dependency entries.
- Lint bans imports of `@unagent/kernel`, `@unagent/kernel/*`, and `@unagent/plugin-*` in `plugins/*/src/**/*.ts`. Shared plugin-to-plugin code belongs in `@unagent/contracts` (see the rationale comment in `plugins/context-default/src/index.ts`).
- Plugin tests may import `@unagent/kernel`, `@unagent/testkit`, and `@unagent/conformance`; put those in `devDependencies` (example: `plugins/mcp-client/package.json`). The lint import ban targets `src` only.

## Package catalog

Workspace naming: directory `plugins/<kebab-name>` → package `@unagent/plugin-<kebab-name>`. Trap: `plugins/plugin-store-local` and `plugins/plugin-runner-node` become `@unagent/plugin-plugin-store-local` / `@unagent/plugin-plugin-runner-node` (doubled `plugin-`).

| Plugin directory | Owns |
| --- | --- |
| `plugins/commands-core` | Built-in slash commands in `src/index.ts` (`exit`), `init.ts` (`/init [focus]`), `approval.ts`, `model.ts`, `code.ts` (`/code`, alias `/ptc`), `autocompact.ts` (`/autocompact [limit|off]`: shows or sets the global auto-compaction limit, persisted as `[agent] auto_compact`), `workflow.ts` (`/workflow <prompt>`). Registers via the `commands` service. |
| `plugins/prompt-default` | `prompt` service; default system prompt (`src/prompt.ts`) and layered `AGENTS.md` discovery (`src/agents-files.ts`). Project file headers render via `displayAgentsPath` as cwd-relative POSIX paths (absolute worktree roots differ per managed Team and would split the prompt-cache prefix); user-level files outside the project keep absolute paths, and `AgentsFileReport.path` stays absolute. Regression: `plugins/prompt-default/test/prompt.test.ts`. |
| `plugins/context-default` | `context` provider built on `deriveMessages` from contracts; reference default context projection. |
| `plugins/compaction` | Provides `context` and `contextCompactor`; `/compact` (`src/index.ts`), checkpoint/project event handling (`src/project.ts`), salvage and summary. `/compact` cuts only at completed turns; automatic compaction (`planSalvage` in `src/plan.ts`) may also cut after a failed turn or between steps of the running turn, whose user input then stays verbatim after the summary. Regression: `plugins/compaction/test/mid-turn.test.ts`. A tool result over `maxToolResultChars` is projected as its start and end around a note with the omitted range and an id (`projectResult`; the id is the event seq, since providers may reuse call ids); the `read_output` tool (`src/read-output.ts`) pages or searches the whole text through `ExecContext.readResult`. Regression: `plugins/compaction/test/read-output.test.ts`. |
| `plugins/loop-default` | `agentLoop` service: turn loop, step/parallel-tool config. |
| `plugins/multiagent-default` | `multiagent` service, subagent catalog, team/task/channel tools (`src/agents.ts`, `src/team-tools.ts`) and detached background-task tools (`src/background-tools.ts`; `subagent`/`start_agent` take `background: true`). |
| `plugins/validator-ajv` | `validator` service, JSON-schema validation via `ajv`. |
| `plugins/tools-fs` | File tools: `read_file` (UTF-8 text plus image-aware PNG/JPEG/WebP/GIF visual blocks). Known image extensions are verified by magic bytes; extensionless images are also recognized. `.bin` and `.dat` are rejected as binary files, even when they contain a supported image. `write_file`, `edit_file`, `list_dir`, `glob`, `grep` (`src/tools.ts`). `glob` and `grep` skip what git ignores (`plugins/workspace-local/src/git-ignore.ts`) unless the pattern spells out the ignored path; `grep` reads files in small parallel batches, scans each batch in file order, and shortens very long lines around the match. Regression: `plugins/tools-fs/test/search.test.ts`. Local images up to 128 MiB get a model display copy bounded to 2000 px on the longest side and 500 KiB (`src/read-image.ts`); small images pass through unchanged, resized images include a coordinate scale, and transformed originals stay in the session blob store but not the request. This file-input limit does not raise the 20 MiB upload limit or override model request limits; `workspace-local` can reject oversized images from size/header without reading the whole file. |
| `plugins/tools-shell` | `shell` plus background `shell_output` / `shell_kill`; explicit `background: true` starts detached work, and a foreground timeout is promoted to a tracked background task. `BackgroundTable.tasks()`/`peekTask()`/`readTaskLog()` expose live process tasks, pid/log paths and recovered orphans to the TUI and `processTask.*` RPCs; timeout config. |
| `plugins/tools-web` | Public web page fetch/HTML-to-text (`src/fetch.ts`, `src/html.ts`). |
| `plugins/tools-plan` | `update_plan` per-agent checklist; minimal definePlugin example. |
| `plugins/workspace-local` | `workspace` service: workspace root, path boundary (`src/boundary.ts`), sandbox/exec (`src/sandbox.ts`, `src/shell.ts`), background processes, append-only task logs and `processes.json` orphan recovery (`src/background.ts`, `src/task-journal.ts`). |
| `plugins/approval-auto` | Scripted `approver` with `policy: allow | deny | read-only`; automation/tests. |
| `plugins/approval-client` | Default `approver` + `approvalInbox` that prompts through the daemon/TUI client. |
| `plugins/model-anthropic` | `model` provider for Anthropic Messages; effort ladder and message/tool mapping. |
| `plugins/model-codex-subscription` | ChatGPT/Codex subscription backend; OAuth refresh, `/codex/models` discovery, Responses SSE mapping and proxy support. Every session sends the stable session id as `prompt_cache_key` plus `session-id`/`thread-id` headers for cache affinity; explicit `cached_tokens: 0` is retained so cache hit rate can be 0%. |
| `plugins/model-openai-compat` | `model` provider for OpenAI-compatible chat/SSE endpoints. |
| `plugins/model-openai-responses` | `model` provider for OpenAI Responses (`/responses`) SSE endpoints, with `input` items, reasoning summaries, function-call items and usage mapping. Both Responses adapters (`model-openai-responses` and `model-codex-subscription`) preserve tool images as `input_image` parts of `function_call_output.output`; text-only outputs remain strings. |
| `plugins/model-source-http` | `modelSource`: discovers models from configured HTTP endpoints for `/model`. Reads `context_window`/`context_length`, modalities and standard `effort.supported_levels`; precedence is `effort_levels_by_model[id]` → endpoint metadata → provider-wide `effort_levels`. `allow` is optional and lists every served model when omitted. |
| `plugins/model-source-reasoning-efforts` | `modelSource` for endpoints exposing per-model reasoning effort metadata in a nested JSON field. Providers select it with `source = "model-source-reasoning-efforts"` and configure the dotted field with `effort_path`; it owns its cache and keeps vendor-specific metadata shapes out of `model-source-http`. |
| `plugins/mcp-client` | `mcp` hub for MCP servers; syncs MCP tools/commands, stdio/HTTP, OAuth login (`src/hub.ts`, `src/tools.ts`, `src/oauth.ts`). |
| `plugins/packages-local` | Runtime package/skill installs from sources/marketplaces; `SKILL.md` loader and `skill` tool confined to the skill directory (`src/skills.ts`), project + user-global (`<home>/skills`, `user:` prefix) discovery (`src/project-skills.ts`, `src/global-skills.ts`); a symlinked skill folder is followed only in the user-global scope; in a project direct child links are skipped and the `skills`/`.agents/skills`/`.claude/skills` root plus its parent chain is lstat/realpath-contained to the project so roots or parents pointing outside it are rejected, `/create-skill` scaffolding (`src/create-skill.ts`), package/MCP wiring (`src/manager.ts`, `src/mcp.ts`). |
| `plugins/store-jsonl` | `store` service: JSONL session event log under the data directory. |
| `plugins/plugin-store-local` | `pluginStore`: immutable hashed storage of model-written plugins. |
| `plugins/plugin-runner-node` | `pluginRunner`: executes model-written plugins in a sandboxed child Node process (`src/child.ts`; bundled to `dist/child.mjs` for the npm CLI). `launchArgs`/`permissionFlag` pick `--permission` (Node ≥22.13/23.5) vs `--experimental-permission` (Node 20); Node 18 has no Permission Model, and the Windows x64 path throws instead of running unsandboxed. |
| `plugins/memory-local` | Local file-backed cross-session memory: `memory_list/search/read/save/forget/note` tools and `/memory` alias; user + project scopes (project isolated by a realpath Git-root/cwd hash; home/root/temp are broad and excluded from always-on project summaries), Markdown index/entries plus quality-gated extraction/consolidation, proposal review, jobs/leases and a default-off scheduler. The prompt section is held stable per session (`SessionSections` in `src/section.ts`): the system prompt precedes the history, so changing it makes the provider bill the whole conversation again. New entries wait for the next session or compaction; removals and edits show on the next request. Regression: `plugins/memory-local/test/section.test.ts`. Details and on-disk layout in `plugins/memory-local/README.md`. |
| `plugins/user-input` | `userInput`/`userInputInbox` services and the built-in `ask_human` tool: arrow-selectable questions with a free-text supplement; the Rust TUI renders the `ask_human` layout slot and routes the answer back through the inbox. |

## Change scenes

| Scene | Start at |
| --- | --- |
| Plugin API, service keys, hook stages, config helpers | `packages/contracts/src/plugin.ts` |
| Activation order, provide/inject enforcement, unload/rollback | `packages/kernel/src/host/plugin-host.ts` |
| Built-in registry or default plugin set/order | `apps/daemon/src/profile.ts` |
| `/init`, `/code`, `/workflow`, other core commands | `plugins/commands-core/src/` |
| Tool schema/behavior or tool pipeline hooks | the matching `plugins/tools-*` package + `packages/contracts/src/tool.ts` |
| Workspace escape/symlink/sandbox/background-shell checks | `plugins/workspace-local/src/` |
| Approval enforcement | `plugins/approval-auto`, `plugins/approval-client` |
| Cross-session memory, extraction/consolidation, scope isolation | `plugins/memory-local/src/` + `plugins/memory-local/README.md` |
| `ask_human` questions and the user-input inbox | `plugins/user-input/src/`, `apps/daemon/src/connection.ts`, `apps/tui-rs/src/ui.rs` |
| Model providers, mapping, SSE, discovery | `plugins/model-anthropic`, `plugins/model-codex-subscription`, `plugins/model-openai-compat`, `plugins/model-openai-responses`, `plugins/model-source-http`, `plugins/model-source-reasoning-efforts` |
| MCP servers/tools/OAuth | `plugins/mcp-client/src/` |
| Skills `SKILL.md`, package installs, marketplace sources, project + user-global skill auto-discovery, `/create-skill` scaffolding | `plugins/packages-local/src/skills.ts`, `src/project-skills.ts`, `src/global-skills.ts`, `src/create-skill.ts`, `src/manager.ts` |
| Session persistence/recovery | `plugins/store-jsonl/src/jsonl-store.ts` |
| Model-written plugin storage/execution | `plugins/plugin-store-local`, `plugins/plugin-runner-node` |
| Context projection, compaction, loop, multiagent | `plugins/context-default`, `plugins/compaction`, `plugins/loop-default`, `plugins/multiagent-default` |
| Import/dependency rules | `scripts/check-deps.ts`, `rslint.config.ts` |

## Add a built-in workspace plugin

1. Create `plugins/<kebab-name>/package.json` with `"name": "@unagent/plugin-<kebab-name>"`, `"private": true`, `"type": "module"`, and exports `{ ".": "./src/index.ts" }`; add `"@unagent/contracts": "workspace:*"` under `dependencies`. No build step runs: Node `>=22.18` executes TypeScript sources directly.
2. Export the factory from `plugins/<kebab-name>/src/index.ts` with `definePlugin`, explicit `resolveConfig`, and registrations inside `apply`; declare `inject`/`provides` service keys and return disposers through `ctx.effect`.
3. Run `pnpm install` so the workspace symlink exists.
4. Wire it in `apps/daemon/src/profile.ts`: import the factory and add it to `BUILTIN_PLUGINS`; also append a `defaultProfile` entry when it should load by default, after the services it injects.
5. Tests protect core flows rather than coverage counts (see root AGENTS.md). Add a colocated test under `plugins/<kebab-name>/test/` only when the plugin touches a core flow or guards a real regression; peripheral/low-risk plugins are verified with the existing suite, a smoke check or manual verification. For the tests you do add, use relative `../src/index.ts` imports for pure unit tests, or `@unagent/testkit` (`testProfile`, `toolsPlugin`, `servicePlugin`, `FakeModel`, `say`) and `@unagent/kernel` in dev dependencies for full-profile flows.
6. If daemon/TUI/protocol surfaces change, follow the vertical slice in root `AGENTS.md` (contracts → kernel → protocol → daemon → TUI).

For a standalone plugin without a workspace package, point the daemon at a profile file using `--profile` and reference a local `./...` or `/...` module that default-exports the definition.

## Test commands

Vitest includes `plugins/*/test/**/*.test.ts` (`vitest.config.ts`); plugin packages define no separate test script.

```sh
pnpm vitest run plugins/tools-plan/test/plan.test.ts   # one file
pnpm vitest run plugins/tools-fs/test/edit-file.test.ts
pnpm test                                              # all workspace tests once
pnpm typecheck                                         # tsconfig.json includes plugins/*/src and test
pnpm lint                                              # includes the plugin import ban
pnpm check:deps                                        # plugin manifest boundary check
```

Reusable conformance suites for loops, context providers and MCP live in `packages/conformance/src/` (library code, not standalone tests). The default runner tests under `plugins/loop-default/test/` and `plugins/context-default/test/` were pruned under the core-only test policy; run the suites from a temporary runner or a core test when that surface changes.

## Update triggers

Update this index when:

- a package is added, removed, renamed, or its exported factory/plugin `name` changes;
- a built-in enters or leaves `BUILTIN_PLUGINS` or `defaultProfile`, including ordering changes;
- `PluginDefinition`, `PluginContext`, `Services`, hook stages or config helpers change in `packages/contracts/src/plugin.ts`;
- the activation/disposal behavior in `packages/kernel/src/host/plugin-host.ts` changes;
- the plugin dependency rules in `scripts/check-deps.ts` or `rslint.config.ts` change;
- core slash commands (`/init`, `/code`, `/workflow`, `/model`, `/approval`, `/autocompact`) are added or renamed;
- `SKILL.md` loading/confinement, skill discovery roots (`project:`/`user:`/`<pkg>:`), `/create-skill`, or package/MCP ownership in `plugins/packages-local` changes;
- plugin test locations, testkit helpers or conformance entry points move.
