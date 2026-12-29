import { spawn } from 'node:child_process';

/** Package whose `latest` dist-tag answers "which version is newest" for registry installs. */
export const PACKAGE_NAME = '@unagent/cli';

const DEFAULT_TIMEOUT_MS = 30_000;

export interface RegistryVersionOptions {
  npm?: string;
  timeoutMs?: number;
}

/**
 * Latest version published to the configured npm registry.
 *
 * Shells out to `npm view` so the registry, mirror, auth and `.npmrc` of the
 * machine that installed the CLI are honored, and so an npm/pnpm/yarn/bun
 * install resolves "latest" without reaching GitHub at all.
 */
export const latestRegistryVersion = async (options: RegistryVersionOptions = {}): Promise<string> => {
  const npm = options.npm ?? (process.platform === 'win32' ? 'npm.cmd' : 'npm');
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(npm, ['view', PACKAGE_NAME, 'version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`npm view ${PACKAGE_NAME} version timed out`));
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`npm view ${PACKAGE_NAME} version exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
  const version = (output.trim().split('\n').pop() ?? '').trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`npm view ${PACKAGE_NAME} version returned "${version}"`);
  return version;
};
