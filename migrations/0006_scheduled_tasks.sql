-- 调度只需读取 UTC 分钟和开关。命令、匹配条件、目标身份及输出均使用工作区密钥加密。
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  utc_minute INTEGER NOT NULL,
  encrypted_payload TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(account_id, enabled, utc_minute);

-- 先占位再连接 SSH。同一时段的重复投递只能有一个执行者，手动执行的 slot 为 NULL。
CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  slot INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  encrypted_payload TEXT NOT NULL,
  UNIQUE(task_id, slot)
);
CREATE UNIQUE INDEX IF NOT EXISTS task_runs_active ON task_runs(task_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS task_runs_history ON task_runs(account_id, task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS task_runs_age ON task_runs(started_at);
