/** Advisory warning when allow-all runs as root (we warn and confirm in the TUI). */
export const allowAllRootWarning = (uid: number | undefined, mode: string): string | null => {
  if (mode === 'allow-all' && uid === 0) {
    return 'running as root with approval.mode "allow-all": the agent has unrestricted root access; prefer a non-root user or an isolated container/VM';
  }
  return null;
};
