# Publish the CLI to npm

Procedure for publishing the `@unagent/cli` package as a fat package: the Node
daemon bundles in `dist/` plus every native TUI binary under
`vendor/<platform>-<arch>/`. GitHub Actions builds all four supported targets
(darwin-arm64, darwin-x64, linux-x64, win32-x64) and aggregates them into
the same package before publishing. The manual steps below are the offline
fallback; the tag-driven workflow is the supported release path.

## Triggering packaging and publishing

Pushing to `main` does **not** package or publish anything. The relevant
workflows are:

- `.github/workflows/ci.yml` runs on pull requests and pushes to `main`:
  typecheck/lint/Vitest plus `cargo test`. It never builds release binaries
  or publishes.
- `.github/workflows/linux-tui.yml` checks the Linux x64 ABI on PRs that
  change the release workflows, compatibility check or Rust dependency manifest/lock.
  It uploads a TUI artifact but never publishes.
- `.github/workflows/release.yml` builds the four native targets, assembles
  the fat tarball, and publishes only for a `v*` tag or an explicit
  `publish=true` dispatch.

| Operation | Build 4 targets + tarball | Publish npm | GitHub Release |
| --- | --- | --- | --- |
| Push to `main` / open PR (`ci.yml`) | No | No | No |
| Push tag `vX.Y.Z` (`release.yml`) | Yes | Yes → `latest` | Yes |
| Push prerelease tag `vX.Y.Z-alpha.n` / `-beta.n` / `-rc.n` | Yes | Yes → matching `alpha`/`beta`/`rc` dist-tag | Yes (marked prerelease) |
| Actions **Release CLI → Run workflow**, `publish` unticked | Yes + `cli-tarball` artifact | No | No |
| `workflow_dispatch` with `publish=true` | Yes | Yes → chosen `alpha`/`beta`/`latest` | No |

### Recommended release: bump version, then push a `v*` tag

Versioning is manual — there is no auto-increment. Bump `version` in
`packages/cli/package.json`, commit/push `main`, then create the matching
annotated tag. npm rejects republishing a version that already exists.

```sh
# edit packages/cli/package.json: "version": "0.1.2"
git add packages/cli/package.json
git commit -m "chore: release v0.1.2"
git push origin main

git tag -a v0.1.2 -m "Release v0.1.2"
git push origin v0.1.2
```

The tag run publishes `@unagent/cli@0.1.2` to `latest` and creates a
GitHub Release with the tarball attached.

### Prereleases: alpha / beta / rc

npm prerelease versions must carry a semver prerelease suffix and must be
published to a non-`latest` dist-tag, or `npm install @unagent/cli` would
install the prerelease for everyone. The workflow derives the dist-tag from the
version in `packages/cli/package.json` (and the matching tag):

- `0.3.0-alpha.1` / tag `v0.3.0-alpha.1` → npm tag `alpha`, GitHub prerelease.
- `0.3.0-beta.2` / tag `v0.3.0-beta.2` → npm tag `beta`, GitHub prerelease.
- `0.3.0-rc.1` / tag `v0.3.0-rc.1` → npm tag `rc`, GitHub prerelease.
- A plain `0.3.0` / `v0.3.0` → `latest` and a normal Release.

Cut a prerelease exactly like a stable release, but with the suffix:

```sh
# edit packages/cli/package.json: "version": "0.3.0-alpha.1"
git add packages/cli/package.json
git commit -m "chore(release): v0.3.0-alpha.1"
git push origin main
git tag -a v0.3.0-alpha.1 -m "Release v0.3.0-alpha.1"
git push origin v0.3.0-alpha.1
```

Install/try a prerelease explicitly:

```sh
npm install -g @unagent/cli@alpha   # or @beta / @0.3.0-alpha.1
```

Promote a tested prerelease to stable by bumping to the plain version
(`0.3.0`), tagging `v0.3.0`, and letting the normal flow publish `latest`.
The TUI/daemon version gate compares the baked version string for inequality,
so prerelease builds restart a mismatched daemon once; there is no semver
ordering edge. The old stale `beta` tag (0.1.0) moves on the next beta.

### Dry run: build and aggregate only (no npm)

```sh
gh workflow run release.yml --ref main          # publish defaults to false
```

Or in the Actions tab: **Release CLI → Run workflow**, leave `publish`
unticked. The run uploads a `cli-tarball` artifact and changes nothing on npm.

### Manual beta / explicit publish

```sh
gh workflow run release.yml --ref main -f publish=true -f tag=beta
```

`tag` is `alpha`, `beta` (default) or `latest`. A dispatch publish does not
create a GitHub Release; only a `v*` tag does. The version in
`packages/cli/package.json` must already be a prerelease (e.g.
`0.3.0-beta.1`) for an `alpha`/`beta` channel, because npm rejects
republishing an existing version and a stable version should not be parked on a
prerelease tag. The repository secret `NPM_TOKEN` (granular token with publish
scope for `@unagent`) must be set.

## Preconditions

- Node.js >= 22.18, pnpm, and a Rust toolchain.
- Logged in to the PUBLIC npm registry; the default machine registry may be an
internal mirror, so always pass the public registry explicitly.
- The working tree is clean and `pnpm check` passes (it includes
`pnpm check:docs`).

## 1. Build a path-free release binary

Build the TUI with path remapping so build-machine home paths do not ship:

    RUSTFLAGS="--remap-path-prefix=$HOME=/build" cargo build --release --manifest-path apps/tui-rs/Cargo.toml

Verify the binary has no machine path:

    strings apps/tui-rs/target/release/unagent-tui | grep -c /Users/

The count must be 0 (or only the neutral `/build/...` remapped paths).

## 2. Place platform binaries and pack the fat package

For each target, build the Rust binary with path remapping and place it at
packages/cli/vendor/<platform>-<arch>/unagent-tui[.exe] (the local build copies
the host binary automatically). CI uploads each binary and the
release job downloads them into these vendor directories.

Then build the platform-independent JS bundles and pack:

    pnpm cli:pack

This writes packages/cli/unagent-cli-<version>.tgz containing `dist/` and every
`vendor/<platform>-<arch>/` binary currently present. The launcher selects the
matching directory at runtime. External JS dependencies and platform-specific
Sharp binaries are installed by npm, not embedded in the tarball. Release CI
installs the tarball and checks a PNG/WebP round-trip on each target before publish.

Inspect the tarball before publishing and confirm the expected platforms:

    tar -tzf packages/cli/unagent-cli-<version>.tgz | grep vendor
    grep -raoI -iE "bytedance|bnpm|super-relay|/Users/" <(tar -xzf packages/cli/unagent-cli-<version>.tgz -O) | head

Expect the intended vendor directories and no internal host, personal home path
or token. A darwin-arm64-only package is fine for the first beta; add the other
targets as CI lands them.

## 3. Publish the single fat package

    npm login --registry=https://registry.npmjs.org
    # The leading ./ is required: a bare `packages/cli/foo.tgz` spec is parsed
    # by npm as a GitHub `owner/repo` shorthand, not a local tarball.
    npm publish ./packages/cli/unagent-cli-<version>.tgz --registry=https://registry.npmjs.org --access public --tag beta

Add `--otp=......` if the account requires 2FA. The package publishConfig sets
the public registry/access; passing `--registry` explicitly still avoids the
machine default internal registry. There is only one package to publish.

## 4. Verify from a clean directory

    npm view @unagent/cli@beta --registry=https://registry.npmjs.org
    rm -rf /tmp/u-pub && mkdir /tmp/u-pub && cd /tmp/u-pub
    npm init -y >/dev/null
    npm install @unagent/cli@beta --registry=https://registry.npmjs.org
    ./node_modules/.bin/unagent --help

## Promote to latest

After multi-platform binaries and a stable release are ready:

    npm dist-tag add @unagent/cli@<version> latest --registry=https://registry.npmjs.org

## Notes

- Bump `version` in packages/cli/package.json before each publish; npm rejects
republishing the same version.
- The npm package includes `dist`, `vendor` and README per the `files`
allowlist; tests/source are excluded. Every supported platform binary is bundled
into the same fat package under `vendor/<platform>-<arch>/`.
- Do not publish from a machine whose default registry is internal without the
explicit public `--registry`; otherwise the package may go to the internal mirror.
- Upgrading the npm package does not kill a long-lived daemon by itself (the
socket/pipe path is version-independent). From 0.1.2 onward the new TUI compares
`ServerInfo.version` with its compile-time `UNAGENT_CLI_VERSION` on
`initialize` and restarts a stale daemon once (non-forced; it keeps the old
daemon if another TUI is attached). The 0.1.1 daemon has no `version` field, so
the 0.1.2 client treats it as stale and restarts it automatically. Before 0.1.2,
restart manually (`lsof -ti ~/.unAgent/daemon.sock | xargs kill` on POSIX, or
end the old `node.exe` on Windows). CI must keep passing
`UNAGENT_CLI_VERSION` from `packages/cli/package.json` to the Rust build for
this gate to match the daemon.

## Automated release (GitHub Actions)

`.github/workflows/release.yml` uses three native build paths on non-macOS
hosted runners:

- `build-tui` builds win32-x64 on `windows-latest`.
- `build-linux-tui` calls the [Linux TUI workflow](../../.github/workflows/linux-tui.yml)
  for linux-x64 in an AlmaLinux 8 container.
- `build-tui-darwin` runs on `ubuntu-latest` and uses the digest-pinned
  `ghcr.io/rust-cross/cargo-zigbuild` image, which includes Rust, Zig and a
  macOS SDK. It cross-compiles `aarch64-apple-darwin` with
  `MACOSX_DEPLOYMENT_TARGET=11.0` and `x86_64-apple-darwin` with
  `MACOSX_DEPLOYMENT_TARGET=10.12`, verifies the Mach-O architecture, and
  uploads the same `tui-darwin-arm64` / `tui-darwin-x64` artifact names used by
  the fat-tarball assembly job.

Build the Linux x64 release binary in AlmaLinux 8 (glibc 2.28), not in the
hosted Ubuntu runner's userspace. A newer build libc can introduce even *weak*
version requirements that print loader warnings on older machines while still
exiting zero. The [ABI check](../../.github/scripts/check-tui-glibc.sh) inspects
ELF version needs and requires clean `--version` output in the baseline image.
The tarball's Linux TUI must match that verified artifact byte for byte.

The workflow aggregates all four artifacts into one fat `@unagent/cli` tarball and
uploads it. The TUI uses syntect's pure-Rust `fancy-regex` backend (not
Oniguruma), has no C build script or native C dependencies, and only shells out
to macOS `pbcopy`/`open`; that is why Linux cross-compilation works without an
Xcode toolchain. The cargo-zigbuild image bundles a third-party extracted macOS
SDK, so keep the image digest pinned and review SDK provenance when updating it.
The current release still has no Developer ID signing or notarization; if that
becomes necessary, add a short macOS signing/notarization job rather than
restoring macOS compile jobs. `codec-smoke` runs on Ubuntu and Windows only,
because Linux cannot execute Mach-O binaries. It builds only on `v*` tags or
`workflow_dispatch`; the publish job runs only for a tag or when the dispatch
`publish` input is true.

One-time setup:

1. Add an npm Granular Access Token (publish + bypass 2FA, scoped to `@unagent`)
as the GitHub repository secret `NPM_TOKEN`.
2. Keep `packages/cli/package.json` `version` aligned with the `v<version>` tag.
3. Push a tag such as `v0.1.1`; the workflow publishes to `latest` and creates a
GitHub Release. For a manual beta, run the workflow from the Actions tab with
`tag=beta` and `publish=true`.

The release matrix now uses only Ubuntu and Windows hosted runners. Add
linux-arm64 later via `ubuntu-24.04-arm` or a Linux ARM cross compile. After
changing TUI code, linker flags or native dependencies, run a local macOS
`unagent-tui --version` smoke test when possible: Linux CI can verify the
Mach-O format but cannot execute the macOS binary.
