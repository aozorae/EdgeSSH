export interface Step {
  command: string;
  check: 'exit' | 'contains' | 'regex';
  pattern: string;
  retries: number;
  fallback: string;
}

export interface Task {
  name: string;
  hostId: string;
  time: string;
  offset: number;
  enabled: boolean;
  steps: Step[];
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface Attempt extends CommandResult {
  step: number;
  attempt: number;
  fallback: boolean;
  command: string;
  startedAt: number;
  finishedAt: number;
  check: Step['check'];
  pattern: string;
  outcome: 'success' | 'exit' | 'mismatch' | 'connection' | 'timeout' | 'overflow';
}

export interface RunDetail {
  attempts: Attempt[];
  target?: string;
  error?: 'changed' | 'auth' | 'connection' | 'timeout' | 'interrupted';
}

export interface TaskRun extends RunDetail {
  id: string;
  slot: number | null;
  startedAt: number;
  finishedAt: number | null;
  status: 'success' | 'failed' | 'running' | 'interrupted';
}

export interface TaskItem extends Task {
  id: string;
  version: number;
  lastAt: number | null;
  lastStatus: TaskRun['status'] | null;
}
