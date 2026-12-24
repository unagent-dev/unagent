# Verification runbook

Use this runbook when a change needs verification, when lint or dependency
commands fail, or when the full suite reports a timeout. The commands below
match the scripts in `package.json`; `AGENTS.md` sections 4-5 carry the
underlying style and testing conventions.

## Verification ladder

Run the cheapest relevant rung first and fix failures before climbing.

1. Targeted Vitest file(s) for the changed behavior.
2. `pnpm typecheck` — `tsc -p tsconfig.json`, no emit (`package.json`).
3. `pnpm lint` — `rslint --max-warnings 0` (`package.json`, `rslint.config.ts`).
4. `pnpm check:deps` — manifest layering via `scripts/check-deps.ts`.
5. `pnpm check` when the change crosses packages, plugins, daemon/TUI
   protocol, or session/event behavior.

`pnpm check` currently runs
`pnpm typecheck && pnpm lint && pnpm check:deps && pnpm check:docs && pnpm test` in that order
(`package.json`), and `pnpm test` is `vitest run`. Use pnpm, not npm or yarn.
Source development requires Node.js `>=22.18` (`engines` in root
`package.json`; Vitest 5 also requires `^22.12`). The **packaged** CLI runtime
floor is Node `>=20` (`packages/cli/package.json`); keep runtime code free of
Node 22-only built-ins such as `node:fs/promises` `glob`. Run
`pnpm install` when workspace dependencies are missing.

For a small, single-area change, a targeted test plus `pnpm typecheck` and
`pnpm lint` is usually sufficient (`AGENTS.md`).

## GitHub Actions CI

`.github/workflows/ci.yml` runs on every pull request and on pushes to
`main` (it does not run on tags and never publishes). Two parallel jobs:

- `node-checks` on `ubuntu-latest` (Node 22, pnpm 11 via
  `pnpm/action-setup`): `pnpm install --frozen-lockfile`, `pnpm typecheck`,
  `pnpm lint`, then `pnpm test` (`vitest run`, end-to-end tests included).
- `rust-tests` on `ubuntu-latest`: `cargo test --manifest-path
  apps/tui-rs/Cargo.toml`.
- `cli-runtime-smoke` on `ubuntu-latest` with a Node 20.3.0/22 runtime matrix:
  builds the `@unagent/cli` JS bundles with the Node 22 toolchain (the TS
  build scripts need 22.18), packs and installs the tarball, round-trips pixels through PNG and lossless WebP,
  then starts the installed `dist/daemon.mjs` under each matrix
  Node until the socket appears. This guards the packaged runtime floor
  (Node 20.3.0); the `node-checks` job stays on Node 22 for typecheck/lint/test.

It intentionally does not run `check:deps` or `check:docs`; run
`pnpm check` locally for the full gate. Release packaging and npm publish are
a separate workflow — see [publish-cli.md](publish-cli.md#triggering-packaging-and-publishing).

## Targeted test commands

Vitest includes the globs declared in `vitest.config.ts`:
`packages/*/test/**/*.test.ts`, `plugins/*/test/**/*.test.ts`,
`apps/*/test/**/*.test.ts`, and root `test/**/*.test.ts`. Pass a file to
`pnpm vitest run`:

```sh
# prompt loading and AGENTS.md discovery
pnpm vitest run plugins/prompt-default/test/prompt.test.ts

# core file tools
pnpm vitest run plugins/tools-fs/test/edit-file.test.ts

# kernel command registry / layered session commands
pnpm vitest run packages/kernel/test/commands.test.ts packages/kernel/test/layered-commands.test.ts

# kernel subagents; catalog coverage is in subagent-catalog.test.ts
pnpm vitest run packages/kernel/test/subagent.test.ts
```

Narrow a file to specific cases with a name pattern:

```sh
pnpm vitest run packages/kernel/test/commands.test.ts -t "case name"
```

Prefer `@unagent/testkit` fakes (`FakeModel`, `say(...)`, test profiles) over
real models in kernel and plugin tests (`AGENTS.md`).

## End-to-end daemon tests

`pnpm test:e2e` runs `test/e2e/` alone; `pnpm test` and the `node-checks` CI job
include it. Each case starts the real `apps/daemon/src/main.ts` process and
talks to it over its socket, so settings parsing, the default plugin profile and
the model wire protocol are covered together. No model key is needed:

- `test/support/mock-model.ts` is a local Chat Completions endpoint. A callback
  picks each reply (text, a tool call or an HTTP error), and every request is
  recorded for assertions.
- `test/support/daemon-process.ts` creates a throwaway home and workspace and
  starts the daemon with a minimal environment, so host settings, proxies and
  Codex logins cannot leak in. `kill('SIGKILL')` stands in for a crash.

Add a case here when a bug needs the assembled daemon to show up. Behavior that
one kernel or plugin can show belongs in that package's tests.

```sh
pnpm vitest run test/e2e/daemon.test.ts -t "resumes a session"
```

## Lint failures

`pnpm lint` runs `rslint --max-warnings 0`, so any warning fails the command,
not only errors. Rules that commonly cause this:

- `max-lines` is `warn` at 300 lines, skipping blank lines and comments
  (`rslint.config.ts`). A file over the threshold fails under
  `--max-warnings 0`; split it into small modules instead of raising the
  limit.
- `complexity` is `warn` at 15 (`rslint.config.ts`), and warnings likewise
  fail the zero-warning threshold.
- `@typescript-eslint/consistent-type-imports` is `error`: use
  `import type { ... }` for type-only imports.
- `@typescript-eslint/no-unused-vars` is `error`; an intentionally unused
  argument needs a leading `_` (`argsIgnorePattern: '^_'`).
- `no-restricted-imports` rules mirror the dependency boundaries for
  `plugins/*/src` and the zero-dependency packages (`rslint.config.ts`).

Do not weaken types, disable rules, or add `@ts-ignore` without a narrowly
explained reason (`AGENTS.md`).

## Dependency layering (`check:deps`)

Run it with:

```sh
pnpm check:deps        # same as node scripts/check-deps.ts
```

`scripts/check-deps.ts` reads workspace `package.json` manifests and enforces:

- The zero-dependency layers `packages/contracts`, `packages/kernel`, and
  `packages/protocol` (`ZERO_DEP_PACKAGES`) may declare only
  `@unagent/contracts` as a runtime dependency (`ZERO_DEP_ALLOWED`). Node.js
  built-ins and relative imports are allowed; the lint
  `ZERO_DEP_BAN` rule also rejects other bare imports inside their `src`.
- Every package directory under `plugins/` must not declare a **runtime**
  `dependencies` entry on `@unagent/kernel` or on another
  `@unagent/plugin-*` package; `check-deps.ts` reads only
  `manifest.dependencies`, so `devDependencies` (kernel, testkit, conformance)
  are exempt. Plugins integrate through `@unagent/contracts` extension points
  and shared services.

`check:deps` inspects manifests; the lint import bans inspect actual source
imports. The checker itself is covered by `test/check-deps.test.ts`.

## Full suite: slow tests and TUI timeouts

`pnpm test` runs the complete Vitest suite once. `vitest.config.ts` sets
`testTimeout: 20_000`; some TUI and process-integration tests are
intentionally slow and can time out when the machine is loaded.

When a full run reports a timeout or an isolated-looking failure:

1. Rerun only the failing file in isolation first, for example
   `pnpm vitest run packages/kernel/test/commands.test.ts`.
2. If it passes alone, treat load or test interaction as likely; do not edit
   unrelated code or loosen timeouts before reproducing the problem.
3. If it still fails, debug that surface and add or update a regression test
   at the lowest useful level.
4. Finish cross-cutting work with a green `pnpm check`. If a full run still
   fails for an environmental reason, record the precise failure (file, test
   name, error or timeout) accurately instead of reporting a green run
   (`AGENTS.md`).

Do not leave `it.only`/`describe.only`, skipped tests, or debug logging in
finished work.

## Filesystem and process test hygiene

Filesystem and process tests must not leak temporary state or live processes:

- Create files under a fresh OS temp directory with `mkdtemp` and a unique
  prefix, and remove it in `afterEach` or `afterAll` with
  `rm(dir, { recursive: true, force: true })`. Prefixes vary by area:
  `plugins/prompt-default/test/prompt.test.ts` uses `'prompt-agents-'` and
  removes `root` in `afterEach`; `test/support/daemon.ts` uses
  `'unagent-sock-'` for its temp socket directory.
- Dispose background shells and child processes in teardown.
  `plugins/tools-shell/test/background.test.ts` calls
  `workspace.shell.killAll?.()` in `afterEach`, and covers killing a command
  with its children plus `killAll` when a session closes.
- Apply deterministic cleanup to daemon processes, MCP servers, and cloned
  package processes as well (`AGENTS.md`, safety invariants).
- Cover invalid input, missing files, user denial or interruption, and
  cleanup where relevant. Denial and interruption are normal outcomes, not
  failures to retry away automatically (`AGENTS.md`).
- Preserve workspace path-escape and symlink checks in file-access and Skill
  reference tests.

## Before committing

```sh
git status
git diff --check
```

Inspect `git status`, stage only files relevant to the requested change, and
ensure `git diff --check` reports no whitespace errors. `.gitignore` excludes
generated or local state including `.unagent/`, `node_modules/`,
`coverage/`, and `*.log`. It also ignores `docs/`, which holds local design
notes and research; do not force-add `docs/` unless explicitly asked. Do not
push unless the user asks (`AGENTS.md`).
