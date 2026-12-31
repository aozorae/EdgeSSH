import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TaskItem, TaskRun } from '../../src/tasks/types';
import { api, type CloudHost } from './cloud-api';
import { TaskEditor, t, zone } from './task-editor';
import './tasks.css';

const statusText = () => ({
  running: t('执行中', 'Running'), success: t('成功', 'Succeeded'), failed: t('失败', 'Failed'),
  interrupted: t('执行中断', 'Interrupted'), changed: t('目标身份已变化，请核实主机后重新保存任务。', 'Target changed. Verify the host and save the task again.'),
  auth: t('认证失败，请检查凭据和指纹。', 'Authentication failed. Check credentials and fingerprints.'),
  connection: t('连接失败或未收到退出码', 'Connection failed or exit code unknown'), timeout: t('执行超时', 'Timed out'),
  overflow: t('输出超过 16 KiB，无法验证', 'Output exceeds 16 KiB'), exit: t('退出码异常', 'Nonzero exit'),
  mismatch: t('输出不匹配', 'Output mismatch'),
});
const stamp = (ms: number, offset: number) => new Date(ms + offset * 60000).toISOString().slice(0, 19).replace('T', ' ');

function Dialog({ title, close, children }: { title: string; close(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current!.showModal(); }, []);
  return <dialog ref={ref} className="host-dialog task-dialog" aria-labelledby="task-heading" onCancel={close}>
    <div className="task-bar"><h2 id="task-heading">{title}</h2><button type="button" className="home-button" aria-label={t('关闭', 'Close')} onClick={close}>×</button></div>
    {children}
  </dialog>;
}

function History({ task }: { task: TaskItem }) {
  const [runs, setRuns] = useState<TaskRun[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  async function load(before?: number) {
    setBusy(true); setError('');
    try {
      const path = '/api/tasks/' + task.id + '/runs' + (before ? '?before=' + before : '');
      const data = await api<{ runs: TaskRun[]; more: boolean }>(path);
      setRuns(before ? [...runs, ...data.runs] : data.runs); setMore(data.more);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, []);
  const labels = statusText();
  return <>
    <div className="task-bar"><p className="task-help">{zone(task.offset)} · {t('加密保留 30 天', 'Encrypted for 30 days')}</p>
      <button className="home-text-button" disabled={busy} onClick={() => void load()}>{t('刷新日志', 'Refresh')}</button></div>
    {error && <p role="alert">{error}</p>}
    {!runs.length && !busy && !error && <p className="task-help">{t('还没有执行记录。', 'No runs yet.')}</p>}
    {runs.map((run, i) => <details className="task-run" key={run.id} open={i === 0}>
      <summary><strong data-result={run.status}>{labels[run.status]}</strong> · {stamp(run.startedAt, task.offset)} · {run.slot ? t('定时', 'Scheduled') : t('手动', 'Manual')}</summary>
      <p className="task-help">{run.slot && t('计划 ', 'Scheduled ') + stamp(run.slot, task.offset) + ' · '}{t('开始 ', 'Started ')}{stamp(run.startedAt, task.offset)}
        {run.finishedAt && ' · ' + t('耗时 ', 'Duration ') + ((run.finishedAt - run.startedAt) / 1000).toFixed(1) + ' s'}</p>
      {run.target && <p className="task-help">{run.target}</p>}
      {run.error && <p role="alert">{labels[run.error]}</p>}
      {run.attempts.map((a, index) => <section key={index} className="task-attempt">
        <strong data-result={a.outcome === 'success' ? 'success' : 'failed'}>{labels[a.outcome]}</strong> · {t('步骤 ', 'Step ')}{a.step} · {a.fallback ? t('备用命令', 'Fallback') : t('尝试 ', 'Attempt ') + a.attempt} · {t('退出码 ', 'Exit ')}{a.code ?? '—'} · {a.finishedAt - a.startedAt} ms
        {a.pattern && <div>{a.check === 'regex' ? t('正则匹配', 'Regex') : t('包含文本', 'Contains')} · <code>{a.pattern}</code></div>}
        <pre>$ {a.command}{a.stdout && '\n' + a.stdout}{a.stderr && '\n[stderr] ' + a.stderr}</pre>
        {a.truncated && <small>{t('日志已截断', 'Log truncated')}</small>}
      </section>)}
    </details>)}
    {busy && <p>{t('正在读取日志…', 'Loading…')}</p>}
    {more && <button className="home-button" disabled={busy} onClick={() => void load(runs.at(-1)?.startedAt)}>{t('更早记录', 'Older runs')}</button>}
  </>;
}

function Tasks({ hosts }: { hosts: CloudHost[] }) {
  const [items, setItems] = useState<TaskItem[]>();
  const [editor, setEditor] = useState<TaskItem | 'new'>();
  const [history, setHistory] = useState<TaskItem>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const sequence = useRef(0);
  async function load() {
    const token = ++sequence.current;
    setError('');
    try {
      const { tasks } = await api<{ tasks: TaskItem[] }>('/api/tasks');
      if (sequence.current === token) setItems(tasks);
    } catch (e) { if (sequence.current === token) setError((e as Error).message); }
  }
  useEffect(() => { void load(); }, []);
  async function action(task: TaskItem, type: 'toggle' | 'delete' | 'run') {
    const host = hosts.find(h => h.id === task.hostId);
    if (type === 'delete' && !confirm(t('删除任务「', 'Delete task “') + task.name + t('」？已有日志保留到期。', '”? Logs expire as scheduled.'))) return;
    if (type === 'run' && !confirm(t('立即执行任务及其失败处理？', 'Run now, including failure actions?') + '\n' + task.name + ' · ' + host?.name)) return;
    setPending(task.id); setError('');
    try {
      const path = '/api/tasks/' + task.id;
      if (type === 'delete') await api(path, 'DELETE');
      else await api(path + '/' + type, 'POST', { version: task.version, enabled: !task.enabled });
      await load();
      if (type === 'run') setHistory(task);
    } catch (e) { setError((e as Error).message); }
    finally { setPending(''); }
  }
  const labels = statusText();
  return <>
    <div className="task-bar task-title">
      <div><p className="home-eyebrow">SSH AUTOMATION</p><h1>{t('定时任务', 'Scheduled tasks')}</h1></div>
      <button className="home-button primary" onClick={() => setEditor('new')}>{t('＋ 新建任务', '+ New task')}</button>
    </div>
    <p className="task-note">{t('云端每 5 分钟检查一次。每天按所选时区执行，实际启动可能延后，无需保持网页在线。', 'The cloud checks every 5 minutes. Daily starts may be delayed. You can close this page.')}</p>
    <div className="task-bar task-summary"><span>{items && t('已启用 ', 'Enabled ') + items.filter(item => item.enabled).length + ' / ' + items.length}</span>
      <button className="home-text-button" onClick={() => void load()}>{t('刷新列表 ↻', 'Refresh ↻')}</button></div>
    {error && <p role="alert">{error}</p>}
    {!items && !error && <p>{t('正在加载…', 'Loading…')}</p>}
    {items?.length === 0 && <div className="task-empty">
      <svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="22" cy="22" r="18"/><path d="M22 11v11l7 4M30 37h14m-7-7v14"/></svg>
      <h2>{t('还没有定时任务', 'No scheduled tasks yet')}</h2>
      <p>{t('从一条 SSH 命令开始，或添加多个步骤组成工作流。', 'Start with one command or build a multi-step workflow.')}</p>
    </div>}
    {items?.map(task => {
      const host = hosts.find(h => h.id === task.hostId);
      const running = pending === task.id || task.lastStatus === 'running';
      return <article className="task-row" key={task.id}>
        <div className="task-clock"><strong>{task.time}</strong><small>{t('每天', 'Daily')} · {zone(task.offset)}</small></div>
        <div className="task-name"><strong>{task.name}</strong><small>{host?.name ?? t('主机已删除', 'Host removed')} · {task.steps.length} {t('步', 'steps')}</small></div>
        <div><span className="task-state" data-enabled={task.enabled}>{task.enabled ? t('已启用', 'Enabled') : t('已暂停', 'Paused')}</span>
          <small>{task.lastStatus && task.lastAt ? <><b data-result={task.lastStatus}>{labels[task.lastStatus]}</b> · {stamp(task.lastAt, task.offset).slice(5, 16)}</> : t('尚未执行', 'Not run yet')}</small></div>
        <div className="task-controls">
          <button className="home-button" onClick={() => setHistory(task)}>{t('执行日志', 'Logs')}</button>
          <button className="home-button" disabled={!!pending || running || !host} onClick={() => void action(task, 'run')}>{running ? t('执行中', 'Running') : t('立即执行', 'Run now')}</button>
          <button className="home-text-button" disabled={!!pending} onClick={() => setEditor(task)}>{t('编辑', 'Edit')}</button>
          <button className="home-text-button" disabled={!!pending} onClick={() => void action(task, 'toggle')}>{task.enabled ? t('暂停', 'Pause') : t('启用', 'Enable')}</button>
          <button className="home-text-button" disabled={!!pending || running} onClick={() => void action(task, 'delete')}>{t('删除', 'Delete')}</button>
        </div>
      </article>;
    })}
    {editor && <Dialog title={editor === 'new' ? t('新建任务', 'New task') : t('编辑任务', 'Edit task')} close={() => setEditor(undefined)}>
      <TaskEditor hosts={hosts} item={editor === 'new' ? undefined : editor} close={() => setEditor(undefined)} saved={() => { setEditor(undefined); void load(); }}/>
    </Dialog>}
    {history && <Dialog title={t('执行日志 · ', 'Logs · ') + history.name} close={() => setHistory(undefined)}><History task={history}/></Dialog>}
  </>;
}

export class TasksPage {
  readonly root = document.createElement('section');
  private view?: Root;
  constructor() { this.root.className = 'tasks-page'; this.root.hidden = true; }
  show(hosts: CloudHost[]) {
    this.root.hidden = false;
    this.view ??= createRoot(this.root);
    this.view.render(<Tasks hosts={hosts}/>);
  }
  hide() {
    this.root.hidden = true;
    this.view?.unmount();
    this.view = undefined;
  }
}
