import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { encryptHost } from '../src/accounts/crypto.ts';
import type { Attempt, Step, Task } from '../src/tasks/types.ts';

const bundle = await build({
  stdin: { contents: `export * from './src/tasks/routes.ts'; export * from './src/tasks/workflow.ts';
    export * from './src/tasks/scheduler.ts'; export * from './src/backend/durable-object.ts';`, loader: 'ts', resolveDir: process.cwd() },
  plugins: [{ name: 'no-sockets', setup(build) {
    build.onResolve({ filter: /^cloudflare:sockets$/ }, () => ({ path: 'sockets', namespace: 'test' }));
    build.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export function connect() { throw Error("No real socket"); }' }));
  } }],
  format: 'esm', platform: 'neutral', bundle: true, write: false,
});
const { tasksRoute, schedule, executeTask, runWorkflow, validateTask, utcMinute, TaskTimeout, SSHSessionDO, nextTick } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

const step: Step = { command: 'echo service', check: 'regex', pattern: '^ready$', fallback: 'notify', retries: 1 };
const input: Task = { name: '巡检', hostId: crypto.randomUUID(), time: '01:05', offset: 480, steps: [step], enabled: true };
const output = (stdout: string, code: number | null = 0) => ({ stdout, code, stderr: '', truncated: false });

test('固定时区跨日、五分钟档和正则校验', () => {
  assert.equal(utcMinute(validateTask(input)), 17 * 60 + 5);
  for (const bad of [{ time: '09:04' }, { time: '24:00' }, { offset: 1 }, { enabled: 1 }, { steps: [] },
    ...[{ pattern: '(' }, { pattern: '(?=x)' }, { command: 'a\nb' }, { retries: 3 }, { fallback: 'a\nb' }]
      .map(patch => ({ steps: [{ ...step, ...patch }] }))]) assert.throws(() => validateTask({ ...input, ...bad }));
});

test('工作流仅重试当前步骤，标准输出匹配后继续，最终失败只执行一次备用命令', async () => {
  const log: Attempt[] = [];
  const replies = [output('hello\nready\n'), output('ready', 1), output('ready'), output('unready'), output('unready'), output('sent')];
  const ok = await runWorkflow([step, { ...step, check: 'contains', command: 'two' , pattern: 'ready' }, step, step],
    async () => replies.shift(), async (attempt: Attempt) => log.push(attempt));
  assert.equal(ok, false);
  assert.deepEqual(log.map(a => [a.step, a.attempt, a.outcome]), [[1,1,'success'], [2,1,'exit'], [2,2,'success'],
    [3,1,'mismatch'], [3,2,'mismatch'], [3,1,'success']]);
  assert.equal(log.at(-1)?.fallback, true);
  assert.equal(log.at(-1)?.command, 'notify');
});

test('超时、未知退出状态、断线时避免重放，输出过长不误判', async () => {
  for (const [expected, execute] of [['timeout', () => { throw new TaskTimeout(); }], ['connection', () => output('', null)],
    ['connection', () => { throw Error('private'); }], ['overflow', () => ({ ...output('ready'), truncated: true })]]) {
    const log: Attempt[] = [];
    assert.equal(await runWorkflow([{ ...step, ...(expected === 'overflow' ? { retries: 0, fallback: '' } : {}) }],
      execute, async (a: Attempt) => log.push(a)), false);
    assert.deepEqual(log.map(a => a.outcome), [expected]);
    assert.doesNotMatch(JSON.stringify(log), /private/);
  }
});

async function fixture() {
  const db = new DatabaseSync(':memory:');
  for (const name of ['0001_accounts', '0002_workspace_state', '0006_scheduled_tasks', '0006_scheduled_tasks']) {
    db.exec(readFileSync(new URL('../migrations/' + name + '.sql', import.meta.url), 'utf8'));
  }
  const prepare = (sql: string) => {
    const query = db.prepare(sql);
    let params: any[] = [];
    const statement = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params); },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  let dials = 0;
  const env = {
    DB: { prepare }, ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
    SSH_SESSIONS: { idFromName: (name: string) => name, get: () => ({ async fetch(request: Request) {
      const started = await executeTask(env, request.headers.get('x-account-id'), await request.json(), async () => {
        dials++; throw Error('No real socket');
      });
      return Response.json({ started });
    } }) },
  };
  async function host(username: string, fingerprint = 'SHA256:' + 'A'.repeat(43)) {
    const sealed = await encryptHost({ host: '8.8.8.8', port: 22, username, fingerprint, password: 'test', authMethod: 'password' },
      env.ENCRYPTION_KEY, 'admin', input.hostId);
    db.prepare("INSERT OR REPLACE INTO hosts VALUES (?, 'admin', ?, 0)").run(input.hostId, sealed);
  }
  await host('admin');
  const call = async (method = 'GET', suffix = '', body?: unknown, owner = 'admin') => {
    const path = '/api/tasks' + suffix;
    const request = new Request('https://example.org' + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return (await tasksRoute(request, env, owner, path)).json();
  };
  return { db, env, host, call, dials: () => dials };
}

test('真实 SQLite 迁移、加密、工作区隔离、指纹限制和手动运行日志', async () => {
  const { db, host, call, dials } = await fixture();
  await assert.rejects(call('POST', '', input, 'other'), /不存在/);
  await host('admin', '');
  await assert.rejects(call('POST', '', input), /指纹/);
  await host('admin');
  const { id } = await call('POST', '', input);
  const path = '/' + id;
  const { tasks: [task] } = await call();
  assert.equal(task.identity, undefined);
  assert.deepEqual(task.steps, input.steps);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM scheduled_tasks').get()), /巡检|echo service|notify/);
  await host('other-user');
  await call('POST', path + '/run', task);
  assert.equal(dials(), 0);
  const { runs } = await call('GET', path + '/runs');
  assert.equal(runs[0].error, 'changed');
  assert.deepEqual((await call('GET', path + '/runs', undefined, 'other')).runs, []);
  await call('POST', path + '/toggle', { version: task.version, enabled: false });
  assert.equal((await call()).tasks[0].enabled, false);
  await call('DELETE', path);
  assert.deepEqual((await call()).tasks, []);
  db.close();
});

test('Cron 重复投递与错过一轮均只拨号一次，失败落库且暂停不再执行', async () => {
  const { env, call, db, dials } = await fixture();
  const tick = Math.floor(Date.now() / 300000) * 300000;
  const slot = tick - 300000;
  const { id } = await call('POST', '', { ...input, time: new Date(slot).toISOString().slice(11, 16), offset: 0 });
  db.prepare('UPDATE scheduled_tasks SET updated_at = ?').run(slot - 1000);
  await Promise.all([schedule(env, tick), schedule(env, tick)]);
  await schedule(env, tick + 300000);
  const { runs } = await call('GET', '/' + id + '/runs');
  assert.equal(dials(), 1);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'failed');
  assert.equal(runs[0].slot, slot);
  assert.equal(runs[0].error, 'connection');
  db.exec('UPDATE scheduled_tasks SET enabled = 0');
  await schedule(env, tick + 86400000);
  assert.equal(dials(), 1);
  db.close();
});

test('闹钟模式首次访问启动，重复访问不推迟，下次唤醒独立续约并执行到期任务', async () => {
  const { env, call, db, dials } = await fixture();
  const values = new Map();
  let alarm: number | null = null;
  let writes = 0;
  const storage = {
    get: (key: string) => values.get(key), put: (key: string, value: unknown) => values.set(key, value),
    getAlarm: () => alarm, setAlarm: (at: number) => { alarm = at; writes++; },
  };
  const oldGet = env.SSH_SESSIONS.get;
  Object.assign(env, { TASK_SCHEDULER: 'alarm' });
  const clock = new SSHSessionDO({ storage, getWebSockets: () => [] }, env);
  env.SSH_SESSIONS.get = (name?: string) => name === 'task-clock' ? clock : oldGet();
  const tick = nextTick(Date.now()) - 300000;
  await call();
  await call('POST', '', { ...input, time: new Date(tick).toISOString().slice(11, 16), offset: 0 });
  assert.equal(writes, 1);
  assert.equal(alarm, tick + 300000);
  db.prepare('UPDATE scheduled_tasks SET updated_at = ?').run(tick - 1);
  alarm = null;
  await clock.alarm();
  assert.equal(writes, 2);
  assert.equal(dials(), 1);
  assert.equal(alarm, tick + 300000);
  Object.assign(env, { TASK_SCHEDULER: 'cron' });
  await clock.alarm();
  assert.equal(writes, 2);
  db.close();
});
