export type ProxyMode = 'auto' | 'stdio' | 'shared';

export interface ProxyOptions {
  mode: ProxyMode;
  socketPath: string;
  serverEntry: string;
  nodeCommand?: string;
  env?: NodeJS.ProcessEnv;
}
