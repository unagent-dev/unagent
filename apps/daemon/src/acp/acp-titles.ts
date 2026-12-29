import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unagentHome } from '@unagent/protocol';
import { safeSessionId } from './acp-mapper.ts';

export interface AcpTitleRecord {
  title: string;
  updatedAt: number;
}

export interface AcpTitleStore {
  get(sessionId: string): Promise<string | undefined>;
  getMany(sessionIds: readonly string[]): Promise<Map<string, string>>;
  set(sessionId: string, title: string): Promise<string>;
}

const filenameFor = (directory: string, sessionId: string): string =>
  join(directory, safeSessionId(sessionId) + '.json');

export const createAcpTitleStore = (directory = join(unagentHome(), 'acp-titles')): AcpTitleStore => {
  const read = async (sessionId: string): Promise<AcpTitleRecord | undefined> => {
    try {
      const raw = await readFile(filenameFor(directory, sessionId), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return undefined;
      const record = parsed as Partial<AcpTitleRecord>;
      if (typeof record.title !== 'string' || record.title === '') return undefined;
      return { title: record.title, updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };

  return {
    async get(sessionId) {
      return (await read(sessionId))?.title;
    },
    async getMany(sessionIds) {
      const result = new Map<string, string>();
      await Promise.all(sessionIds.map(async (sessionId) => {
        const title = await read(sessionId);
        if (title !== undefined) result.set(sessionId, title.title);
      }));
      return result;
    },
    async set(sessionId, title) {
      const safeId = safeSessionId(sessionId);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const record: AcpTitleRecord = { title, updatedAt: Date.now() };
      await writeFile(filenameFor(directory, safeId), JSON.stringify(record, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
      });
      return title;
    },
  };
};
