import { HarnessError, SESSION_FORMAT_VERSION, type LoadedLog } from '@unagent/contracts';

/** One step vN -> vN+1. Migrations return new events and never touch committed files. */
export interface Migration {
  from: number;
  migrate(log: LoadedLog): LoadedLog;
}

/** Ordered by `from`. */
const MIGRATIONS: readonly Migration[] = [
  {
    // v2 adds the additive `turn/steered` event and optional `intent` /
    // `clientMessageId` fields on `input/accepted`. Existing events stay valid
    // as-is, so the migration only advances the header; projection learns the
    // new event type.
    from: 1,
    migrate(log) {
      return { ...log, header: { ...log.header, formatVersion: 2 } };
    },
  },
  {
    // v3 adds the additive `output/repair` event and optional `outputSchema`
    // on `input/accepted`. Existing events stay valid as-is, so the migration
    // only advances the header; projection learns the new event type.
    from: 2,
    migrate(log) {
      return { ...log, header: { ...log.header, formatVersion: 3 } };
    },
  },
  {
    // v4 adds optional `attachments` metadata on `input/accepted`; image bytes
    // live in the binary blob store. Existing events stay valid as-is, so the
    // migration only advances the header.
    from: 3,
    migrate(log) {
      return { ...log, header: { ...log.header, formatVersion: 4 } };
    },
  },
  {
    // v5 distinguishes typed background notifications from ordinary inputs. Do not
    // reclassify older peer messages by their user-controlled text on replay.
    from: 4,
    migrate(log) {
      return { ...log, header: { ...log.header, formatVersion: 5 } };
    },
  },
  {
    // v6 adds durable `background/task` lifecycle events. Existing logs need no
    // rewrite; recovery reconciles tasks that were running when the process died.
    from: 5,
    migrate(log) {
      return { ...log, header: { ...log.header, formatVersion: 6 } };
    },
  },
  {
    // v7 adds the durable `tool/loaded` event of deferred tool loading. Existing
    // logs need no rewrite: without such an event every tool stays directly visible.
    from: 6,
    migrate(log) {
      return { ...log, header: { ...log.header, formatVersion: 7 } };
    },
  },
];

export const upgradeLog = (log: LoadedLog, migrations: readonly Migration[] = MIGRATIONS): LoadedLog => {
  let current = log;
  if (current.header.formatVersion > SESSION_FORMAT_VERSION) {
    throw new HarnessError(
      'log_version_unsupported',
      `session ${current.header.sessionId} uses format v${current.header.formatVersion}; this build reads up to v${SESSION_FORMAT_VERSION}`,
    );
  }
  while (current.header.formatVersion < SESSION_FORMAT_VERSION) {
    const step = migrations.find((migration) => migration.from === current.header.formatVersion);
    if (step === undefined) {
      throw new HarnessError('log_version_unsupported', `no migration from format v${current.header.formatVersion}`);
    }
    current = step.migrate(current);
  }
  return current;
};
