import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Unit tests must not depend on the host's real Codex login. Point CODEX_HOME at
// a path with no auth.json so auto-discovery stays inert unless a test sets it
// to a fixture directory. Tests that exercise Codex detection override this.
process.env.CODEX_HOME = join(tmpdir(), 'unagent-vitest-no-codex');
