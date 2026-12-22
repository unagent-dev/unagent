import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(packageRoot, 'dist');
const packageJson = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { version?: string };
const npmExecPath = process.env.npm_execpath ?? '';
const userAgent = process.env.npm_config_user_agent ?? '';
let method: 'npm' | 'pnpm' | 'yarn' | 'bun' = 'npm';
if (/pnpm/i.test(`${npmExecPath} ${userAgent}`)) method = 'pnpm';
else if (/yarn/i.test(`${npmExecPath} ${userAgent}`)) method = 'yarn';
else if (/bun/i.test(`${npmExecPath} ${userAgent}`)) method = 'bun';

const now = new Date().toISOString();
const manifest = {
  method,
  packageManager: method,
  packageRoot,
  version: packageJson.version ?? 'unknown',
  installedAt: now,
  source: 'package-postinstall',
};

try {
  if (!existsSync(distDir)) mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, 'install.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
} catch (error) {
  // Some global package layouts are read-only. Persist the same fact in the
  // user home so update still uses the original package manager channel.
  try {
    const home = process.env.UNAGENT_HOME?.trim() || join(homedir(), '.unAgent');
    const recordPath = join(home, 'install.json');
    let detectedAt = now;
    try {
      const existing = JSON.parse(readFileSync(recordPath, 'utf8')) as { detectedAt?: string };
      if (existing.detectedAt) detectedAt = existing.detectedAt;
    } catch { /* first record or corrupted file */ }
    mkdirSync(home, { recursive: true });
    writeFileSync(recordPath, JSON.stringify({
      method,
      channel: method,
      packageRoot,
      reason: 'package postinstall fallback record',
      detectedAt,
      updatedAt: now,
    }, null, 2) + '\n', { mode: 0o600 });
  } catch (fallbackError) {
    console.warn(`unagent: could not record install method: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`);
  }
  console.warn(`unagent: could not write package install manifest: ${error instanceof Error ? error.message : String(error)}`);
}
