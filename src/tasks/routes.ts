import type { Env } from '../types';
import { decryptHost, encryptHost } from '../accounts/crypto';
import { APIError, json, readJSON } from '../accounts/http';
import { taskTarget } from './ssh';
import { dispatch, ensureTaskClock, readTask, type TaskRow } from './scheduler';
import type { RunDetail } from './types';
import { utcMinute, validateTask } from './workflow';

interface RunRow {
  id: string;
  slot: number | null;
  started_at: number;
  finished_at: number | null;
  status: string;
  encrypted_payload: string;
}

async function history(env: Env, owner: string, id: string, request: Request) {
  const before = Number(new URL(request.url).searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(before)) throw new APIError('日志时间无效。');
  const { results } = await env.DB.prepare(`SELECT * FROM task_runs WHERE task_id = ? AND account_id = ?
    AND started_at < ? ORDER BY started_at DESC LIMIT 11`).bind(id, owner, before).all<RunRow>();
  const runs = await Promise.all(results.slice(0, 10).map(async row => ({
    id: row.id, slot: row.slot, startedAt: row.started_at, finishedAt: row.finished_at, status: row.status,
    ...await decryptHost<RunDetail>(row.encrypted_payload, env.ENCRYPTION_KEY, owner, 'run:' + row.id),
  })));
  return json({ runs, more: results.length > 10 });
}

export async function tasksRoute(request: Request, env: Env, owner: string, path: string): Promise<Response> {
  const match = /^\/api\/tasks(?:\/([a-f0-9-]{36})(?:\/(runs|run|toggle))?)?$/.exec(path);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  const method = request.method;
  // 首次打开或写入时启动独立时钟。若无法设置闹钟，不能让用户误以为任务已启用。
  if (env.TASK_SCHEDULER === 'alarm' && (!id || method === 'PUT' || action === 'toggle')) {
    await ensureTaskClock(env, owner);
  }
  if (!id && method === 'GET') {
    const { results } = await env.DB.prepare(`SELECT t.*,
      (SELECT status FROM task_runs WHERE task_id = t.id AND account_id = t.account_id ORDER BY started_at DESC LIMIT 1) AS last_status,
      (SELECT MAX(started_at) FROM task_runs WHERE task_id = t.id AND account_id = t.account_id) AS last_at
      FROM scheduled_tasks t WHERE account_id = ? ORDER BY utc_minute, id`)
      .bind(owner).all<TaskRow & { last_status: string | null; last_at: number | null }>();
    const tasks = await Promise.all(results.map(async row => {
      const { identity, ...task } = await readTask(env, owner, row);
      return { ...task, id: row.id, enabled: Boolean(row.enabled), version: row.updated_at,
        lastStatus: row.last_status, lastAt: row.last_at };
    }));
    return json({ tasks });
  }
  if (action === 'runs' && method === 'GET') return history(env, owner, id, request);
  if (id && !action && method === 'DELETE') {
    const deleted = await env.DB.prepare(`DELETE FROM scheduled_tasks WHERE id = ? AND account_id = ?
      AND NOT EXISTS(SELECT 1 FROM task_runs WHERE task_id = ? AND status = 'running')`).bind(id, owner, id).run();
    if (!deleted.meta.changes) throw new APIError('任务已删除或正在运行。', 409);
    return json({ ok: true });
  }
  if (method !== (id && !action ? 'PUT' : 'POST') || action === 'runs') throw new APIError('不支持此请求方法。', 405);
  const body = await readJSON(request, 64 * 1024);
  if (id && !Number.isSafeInteger(body.version)) throw new APIError('请刷新任务列表。', 409);
  const version = Number(body.version);
  if (action === 'run') {
    const result = await dispatch(env, owner, { id, version, slot: null });
    if (!result.started) throw new APIError('任务已变更或正在执行，请刷新列表。', 409);
    return json(result);
  }
  const now = Date.now();
  if (action === 'toggle') {
    if (typeof body.enabled !== 'boolean') throw new APIError('任务状态无效。');
    const result = await env.DB.prepare('UPDATE scheduled_tasks SET enabled = ?, updated_at = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
      .bind(Number(body.enabled), now, id, owner, version).run();
    if (!result.meta.changes) throw new APIError('任务已变更，请刷新列表。', 409);
    return json({ ok: true });
  }
  const task = validateTask(body);
  const { identity } = await taskTarget(env, owner, task.hostId);
  const taskId = id ?? crypto.randomUUID();
  const encrypted = await encryptHost({ ...task, identity }, env.ENCRYPTION_KEY, owner, 'task:' + taskId);
  const fields = [Number(task.enabled), utcMinute(task), encrypted, now];
  const result = id
    ? await env.DB.prepare(`UPDATE scheduled_tasks SET enabled = ?, utc_minute = ?, encrypted_payload = ?, updated_at = ?
        WHERE id = ? AND account_id = ? AND updated_at = ?`).bind(...fields, id, owner, version).run()
    : await env.DB.prepare(`INSERT INTO scheduled_tasks(id, account_id, enabled, utc_minute, encrypted_payload, updated_at)
        SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM scheduled_tasks WHERE account_id = ?) < 24`)
      .bind(taskId, owner, ...fields, owner).run();
  if (!result.meta.changes) throw new APIError(id ? '任务已变更，请刷新列表。' : '最多可保存 24 个定时任务。', 409);
  return json({ id: taskId }, id ? 200 : 201);
}
