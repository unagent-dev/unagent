# Contributing to unAgent

Thanks for your interest. unAgent is a local-first, plugin-first terminal coding
agent. This guide covers how to set up the workspace, how changes are structured,
and the bar for tests and documentation.

## Code of conduct

Be respectful and constructive. By participating you agree to keep discussions
welcoming and focused on the project.

## Before you start

- Node.js >= 22.18 (the repo uses native TypeScript execution).
- pnpm 11 via Corepack: `corepack enable && corepack prepare pnpm@11.21.0 --activate`.
- A stable Rust toolchain (edition 2021) for the TUI.
- Git.

```sh
pnpm install
pnpm tui          # build and run the Rust TUI with the dev daemon
pnpm daemon       # or run the Node daemon only
```

The packaged CLI includes native TUI binaries for macOS arm64/x64, Linux x64
and Windows x64. macOS binaries are cross-compiled on Linux in CI; on other
platforms build the Rust TUI from source.

## Repository layout

| Path | Purpose |
| --- | --- |
| `apps/tui-rs` | Rust/Ratatui terminal client (largest surface) |
| `apps/daemon` | Node JSON-RPC daemon, settings and plugin profile |
| `packages/contracts` | Shared types, events, commands, tool/plugin contracts (zero runtime deps) |
| `packages/kernel` | Session actor, event log, command bus, agent tree, tool pipeline, recovery |
| `packages/protocol` | JSON-RPC framing, methods and socket paths |
| `packages/cli` | npm package bundles and the platform TUI binary |
| `plugins/*` | Model providers, tools, MCP, memory, skills, approval, stores and more |
| `test/` | Root cross-package acceptance tests |
| `.agents/` | Domain architecture maps, runbooks and ADRs |

The dependency layering is enforced by `pnpm check:deps` and the lint import
bans: contracts stays dependency-free, kernel depends only on `node:` and
contracts, and plugins never import kernel or other plugins.

## Common commands

```sh
pnpm typecheck      # TypeScript, no emit
pnpm lint           # rslint with zero warnings allowed
pnpm check:deps     # package dependency layering
pnpm check:docs     # doc links and test anchors
pnpm test           # Vitest once (core-focused)
pnpm check          # typecheck + lint + check:deps + check:docs + test
pnpm vitest run packages/kernel/test/session.test.ts
cargo test --manifest-path apps/tui-rs/Cargo.toml
cargo clippy --manifest-path apps/tui-rs/Cargo.toml --all-targets
cargo fmt --manifest-path apps/tui-rs/Cargo.toml
```

Use pnpm, not npm or yarn, for workspace work. Node >= 22.18 is required.

## Making a change

1. Open an issue or discussion for non-trivial work so the direction is clear.
2. Create a branch from `main` (or the active feature branch).
3. Make the smallest coherent change. Follow the vertical slice for behavior:
   contracts -> kernel -> protocol -> daemon -> TUI.
4. Keep public behavior and typed contracts stable unless the change is intentional.
5. Run the relevant checks before opening a pull request.

Commit messages follow the repository style: an optional area prefix, then a
concise imperative summary. Examples:

```text
TUI: coalesce caret placement and smooth shimmer sweeps
Skills: add user-global skills and /create-skill scaffold
Scripts: match only the exact daemon socket owner
```

## Testing policy: protect core flows

Tests exist to keep the core agent loop working; they are not a coverage target.

- Add a focused regression test when you touch a core flow: session/turn
  lifecycle, the model/tool pipeline and command routing, the JSONL event log,
  resume/crash recovery, daemon RPC/protocol, model calls/switching, approval/
  sandbox boundaries, or core TUI input/rendering.
- For peripheral or low-risk changes (one plugin feature, docs, copy, styling, a
  helper), prefer the smallest verification: an existing test run, a smoke check
  or manual verification. Do not add a new unit test by default.
- Write temporary or exploratory tests to verify an idea, then delete them before
  committing. Do not commit debug probes, intermediate states or tests with no
  independent regression value.
- Prefer extending an existing test over adding a duplicate file; one high-value
  case beats many overlapping cases.
- Use `@unagent/testkit` (`FakeModel`, `say(...)`, `testProfile`) instead of real
  models. Filesystem/process tests must use temp directories and clean up.

The maintained suite is intentionally core-focused. If a full run times out under
load, rerun the failing file in isolation before changing unrelated code.

## Documentation is part of the change

When a change alters behavior, file paths, commands, RPC shapes or test entry
points (including deleting files or tests), update the owning document in the
same commit. Use the routing table in `AGENTS.md` section 9 to find the owner:
`.agents/domains/`, `.agents/runbooks/`, or a package-local `AGENTS.md`.

Run `pnpm check:docs` to verify markdown links and `vitest run` anchors. It is
part of `pnpm check`. The knowledge standards live in
`.agents/CONTRIBUTING.md`; agents working in the repo should also read `AGENTS.md`.

## Adding a plugin, provider or tool

- Implement with `definePlugin` and explicit `resolveConfig`; validate untrusted
  config and throw `HarnessError("config_invalid", ...)`.
- Declare `inject`/`provides` service keys; activation is topologically ordered.
- Register tools/commands through the context registries and return disposers
  from `ctx.effect`.
- Add the factory to `apps/daemon/src/profile.ts` (`BUILTIN_PLUGINS`, and
  `defaultProfile` when it should load by default) in the correct order.
- Never import `@unagent/kernel` or another plugin from plugin runtime source.
  Shared code belongs in `@unagent/contracts`.

## Security and privacy

unAgent executes local tools and can run shell commands. Respect the existing
approval, workspace-path and sandbox boundaries; do not weaken them for
convenience.

Do not commit internal hostnames, internal registry URLs, real API keys, tokens,
personal paths or company identifiers. Use `example.com` and obviously fake
values in fixtures. The repository is public; treat every added string as
potentially visible.

## Pull requests

- Keep the diff focused and describe what changed and why.
- Link related issues and note any breaking change or migration.
- Ensure `pnpm check` is green (or document a precise, unrelated failure).
- For TUI changes, run `cargo test` and ideally `cargo clippy`/`cargo fmt`.
- A maintainer will review behavior, tests and documentation. Review is a human
judgment call; automated checks do not replace it.

## License

By contributing, you agree that your contributions are licensed under the MIT
License described in `LICENSE`.
