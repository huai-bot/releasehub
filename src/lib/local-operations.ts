import { dispatch } from './bridge';

export type LocalFileKind = 'script' | 'installer';
export interface LocalFile { id: string; path: string }
export type LocalRequest =
  | { kind: 'powershell'; command: string }
  | { kind: LocalFileKind; id: string }
  | { kind: 'scriptPath' | 'installerPath'; path: string };
export interface LocalResult {
  status: 'exited' | 'stopped' | 'timedOut' | 'launched';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export const pickLocalFile = (kind: LocalFileKind) => dispatch('assistant_local_pick', { kind });
export const runLocal = (request: LocalRequest) => dispatch('assistant_local_run', { request });
export const stopLocal = () => dispatch('assistant_local_stop', {});
export const getLocalDiagnostics = () => dispatch('assistant_diagnostics_status', {});
export const setLocalDiagnostics = (enabled: boolean) => dispatch('assistant_diagnostics_set', { enabled });
