export { ClientConnection, DEFAULT_CONTROL, RESYNC_THRESHOLD, SERVER_CAPABILITIES, type DaemonControl } from './connection.ts';
export {
  SessionAttachmentRegistry,
  createAttachmentReader,
  newAttachmentId,
  prepareImage,
  provideAttachmentReader,
  readImageDimensions,
  sniffImageMediaType,
  storeImageAttachment,
} from './attachment-store.ts';
export { BUILTIN_PLUGINS, defaultProfile, loadProfileFile } from './profile.ts';
export { startServer, type DaemonServer } from './server.ts';
export { SETTINGS_TEMPLATE, applyEnvOverrides, loadSettings, parseSettings, type LoadResult, type ModelSettings, type Settings } from './settings.ts';
export { selectedModel, type ModelEntry } from './model-settings.ts';
export { agentCatalog } from './agent-settings.ts';
