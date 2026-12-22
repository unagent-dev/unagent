// Builds the self-contained npm CLI artifact:
//   dist/daemon.mjs    — the Node daemon + kernel + contracts/protocol + all
//                        built-in plugins bundled into one ESM file.
//   dist/child.mjs     — the plugin-runner child (bundled from child.ts).
//   dist/unagent.mjs   — the cross-platform launcher (bin/unagent.ts).
//   vendor/<platform>-<arch>/unagent-tui — the native Rust TUI binary.
//
// Third-party runtime packages stay external and are installed from the
// package's dependencies; only @unagent/* workspace sources are bundled.

import { build } from 'esbuild';
import { chmodSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, '..');
const repoRoot = resolve(cliRoot, '../..');
const dist = join(cliRoot, 'dist');
await mkdir(dist, { recursive: true });
// install.json is created by the installed package's postinstall hook. Never
// ship a manifest recorded on the maintainer/build machine.
rmSync(join(dist, 'install.json'), { force: true });

// Externalize every bare third-party specifier (including subpaths) while
// bundling the @unagent/* workspace sources and relative imports.
const externalThirdParty = {
  name: 'external-third-party',
  setup(build: { onResolve: (filter: RegExp, cb: (args: { path: string }) => { path: string; external?: boolean } | undefined) => void }) {
    build.onResolve({ filter: /^[^./]/ }, (args) => {
      // On Windows an absolute path like D:\... starts with a drive letter and
      // passes the bare-specifier filter; never externalize files (including
      // the entry point) — let esbuild resolve them normally.
      if (isAbsolute(args.path) || /^[a-zA-Z]:[\\/]/.test(args.path)) return undefined;
      if (args.path.startsWith('@unagent/')) return undefined;
      return { path: args.path, external: true };
    });
  },
};

console.log('[cli] bundling daemon -> dist/daemon.mjs');
await build({
  entryPoints: [join(repoRoot, 'apps/daemon/src/main.ts')],
  outfile: join(dist, 'daemon.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  banner: { js: '#!/usr/bin/env node' },
  plugins: [externalThirdParty],
  logLevel: 'info',
  legalComments: 'none',
});
chmodSync(join(dist, 'daemon.mjs'), 0o755);

console.log('[cli] bundling plugin-runner child -> dist/child.mjs');
await build({
  entryPoints: [join(repoRoot, 'plugins/plugin-runner-node/src/child.ts')],
  outfile: join(dist, 'child.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'info',
  legalComments: 'none',
});


console.log('[cli] bundling app proxy -> dist/app-proxy.mjs');
await build({
  entryPoints: [join(cliRoot, 'src/app-proxy.ts')],
  outfile: join(dist, 'app-proxy.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  plugins: [externalThirdParty],
  logLevel: 'info',
  legalComments: 'none',
});
chmodSync(join(dist, 'app-proxy.mjs'), 0o755);

console.log('[cli] bundling upgrade supervisor -> dist/upgrade-supervisor.mjs');
await build({
  entryPoints: [join(cliRoot, 'src/upgrade-supervisor.ts')],
  outfile: join(dist, 'upgrade-supervisor.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  plugins: [externalThirdParty],
  logLevel: 'info',
  legalComments: 'none',
});
chmodSync(join(dist, 'upgrade-supervisor.mjs'), 0o755);
console.log('[cli] bundling postinstall -> dist/postinstall.mjs');
await build({
  entryPoints: [join(cliRoot, 'scripts/postinstall.ts')],
  outfile: join(dist, 'postinstall.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'info',
  legalComments: 'none',
});

console.log('[cli] bundling launcher -> dist/unagent.mjs');
await build({
  entryPoints: [join(cliRoot, 'bin/unagent.ts')],
  outfile: join(dist, 'unagent.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  logLevel: 'info',
  legalComments: 'none',
});
chmodSync(join(dist, 'unagent.mjs'), 0o755);

const platform = process.platform;
const arch = process.arch;
const binName = platform === 'win32' ? 'unagent-tui.exe' : 'unagent-tui';
const vendorDir = join(cliRoot, 'vendor', `${platform}-${arch}`);
await mkdir(vendorDir, { recursive: true });
const release = join(repoRoot, 'apps/tui-rs/target/release', binName);
const debug = join(repoRoot, 'apps/tui-rs/target/debug', binName);
const sourceBinary = existsSync(release) ? release : existsSync(debug) ? debug : undefined;
if (sourceBinary) {
  const target = join(vendorDir, binName);
  copyFileSync(sourceBinary, target);
  if (platform !== 'win32') chmodSync(target, 0o755);
  // Match either separator; a naive `/release/` test misses Windows paths.
  const isRelease = sourceBinary.split(/[\\/]/).includes('release');
  console.log('[cli] bundled TUI binary (' + (isRelease ? 'release' : 'debug') + ') -> ' + target);
} else {
  console.warn('[cli] WARNING: no built Rust TUI binary found; run cargo build --release in apps/tui-rs');
}

console.log('[cli] build complete');
