import type { Env } from '../types';
import { decryptHost, encryptHost } from '../accounts/crypto';
import { workspaceState } from '../accounts/workspace';
import { SSHAuthDefectError } from '../ssh/client';
import { taskTarget, withTaskSSH, type Dial } from './ssh';
import { runWorkflow, TaskTimeout } from './workflow';
import type { RunDetail, Task } from './types';

export interface SavedTask extends Task { identity: string }
export interface TaskRow { id: string; updated_at: number; encrypted_payload: string; enabled: number; utc_minute: number }
interface Dispatch { id: string; version: number; slot: number | null }

const minute = 60_000;
const day = 1440 * minute;
const interval = 5 * minute;

export function nextTick(now: number): number {
  return (Math.floor(now / interval) + 1) * interval;
}

export async function ensureTaskClock(env: Env, owner: string) {
  const clock = env.SSH_SESSIONS.get(env.SSH_SESSIONS.idFromName('task-clock'));
  const response = await clock.fetch(new Request('https://session.internal/task-clock', {
    method: 'POST', headers: { 'x-account-id': owner },
  }));
  if (!response.ok) throw new Error('Clock unavailable');
}

export function readTask(env: Env, owner: string, row: TaskRow) {
  return decryptHost<SavedTask>(row.encrypted_payload, env.ENCRYPTION_KEY, owner, 'task:' + row.id);
}

export async function dispatch(env: Env, owner: string, job: Dispatch) {
  // 每个任务在独立 DO 中使用现有的受限拨号器。浏览器不能指定执行内容或直接调用此内部路径。
  const object = env.SSH_SESSIONS.get(env.SSH_SESSIONS.idFromName('task:' + job.id));
  const response = await object.fetch(new Request('https://session.internal/task', {
    method: 'POST', headers: { 'x-account-id': owner }, body: JSON.stringify(job),
  }));
  if (!response.ok) throw new Error('Task dispatch failed');
  return response.json<{ started: boolean }>();
}

export async function schedule(env: Env, scheduledTime: number) {
  const { accountId } = await workspaceState(env);
  const now = Date.now();
  // Worker 被中断时保留已完成的步骤，后续扫描只标记中断，不重放未知结果的命令。
  await env.DB.prepare("UPDATE task_runs SET status = 'interrupted', finished_at = ? WHERE status = 'running' AND started_at < ?")
    .bind(now, now - 5 * minute).run();
  if (new Date(scheduledTime).getUTCMinutes() === 0) {
    await env.DB.prepare('DELETE FROM task_runs WHERE started_at < ?').bind(now - 30 * day).run();
  }
  const tick = nextTick(scheduledTime) - interval;
  // 额外回看两个时段，补偿偶发漏投。跨 UTC 午夜仍按原计划日期去重。
  const slots = [tick, tick - 5 * minute, tick - 10 * minute];
  const minutes = slots.map(slot => (slot % day) / minute);
  const due = await env.DB.prepare(`SELECT id, updated_at, utc_minute FROM scheduled_tasks
    WHERE account_id = ? AND enabled = 1 AND utc_minute IN (?, ?, ?)`)
    .bind(accountId, ...minutes).all<TaskRow>();
  const jobs = due.results.flatMap(row => {
    const slot = slots[minutes.indexOf(row.utc_minute)];
    return row.updated_at <= slot && slot <= now && now - slot < 15 * minute ? [{ id: row.id, version: row.updated_at, slot }] : [];
  });
  const results = await Promise.allSettled(jobs.map(job => dispatch(env, accountId, job)));
  if (results.some(result => result.status === 'rejected')) throw new Error('Scheduled dispatch failed');
}

export async function executeTask(env: Env, owner: string, job: Dispatch, dial: Dial): Promise<boolean> {
  const row = await env.DB.prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND account_id = ? AND updated_at = ?')
    .bind(job.id, owner, job.version).first<TaskRow>();
  if (!row) return false;
  const id = crypto.randomUUID();
  const detail: RunDetail = { attempts: [] };
  const seal = () => encryptHost(detail, env.ENCRYPTION_KEY, owner, 'run:' + id);
  const claim = await env.DB.prepare(`INSERT OR IGNORE INTO task_runs(id, account_id, task_id, slot, started_at, status, encrypted_payload)
    SELECT ?, account_id, id, ?, ?, 'running', ? FROM scheduled_tasks
    WHERE id = ? AND account_id = ? AND updated_at = ? AND (? IS NULL OR enabled = 1)`)
    .bind(id, job.slot, Date.now(), await seal(), job.id, owner, job.version, job.slot).run();
  if (!claim.meta.changes) return false;

  let success = false;
  try {
    const task = await readTask(env, owner, row);
    const target = await taskTarget(env, owner, task.hostId);
    if (target.identity !== task.identity) detail.error = 'changed';
    else {
      detail.target = target.config.username + '@' + target.config.host + ':' + target.config.port;
      success = await withTaskSSH(env, owner, target.config, dial, execute =>
        runWorkflow(task.steps, execute, async attempt => {
          detail.attempts.push(attempt);
          // 先落盘再开始下一条，重试和失败处理都能单独追溯。
          const saved = await env.DB.prepare("UPDATE task_runs SET encrypted_payload = ? WHERE id = ? AND status = 'running'")
            .bind(await seal(), id).run();
          if (!saved.meta.changes) throw new Error('Run interrupted');
        }));
    }
  } catch (error) {
    detail.error = error instanceof SSHAuthDefectError ? 'auth' : error instanceof TaskTimeout ? 'timeout'
      : detail.attempts.length ? 'interrupted' : 'connection';
  }
  await env.DB.prepare("UPDATE task_runs SET status = ?, finished_at = ?, encrypted_payload = ? WHERE id = ? AND status = 'running'")
    .bind(success ? 'success' : 'failed', Date.now(), await seal(), id).run();
  return true;
}
