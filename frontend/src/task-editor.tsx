import React, { useState } from 'react';
import type { Task, Step, TaskItem } from '../../src/tasks/types';
import { api, type CloudHost } from './cloud-api';

export const t = (zh: string, en: string) => document.documentElement.lang === 'en' ? en : zh;
const pad = (n: number) => String(n).padStart(2, '0');
export const zone = (n: number) => 'UTC' + (n >= 0 ? '+' : '−') + pad(Math.floor(Math.abs(n) / 60)) + ':' + pad(Math.abs(n) % 60);
const offsets = Array.from({ length: 105 }, (_, i) => i * 15 - 720)
  .filter(n => n % 60 === 0 || [-570, -210, 210, 270, 330, 345, 390, 525, 570, 630, 765, 825].includes(n));
const emptyStep = (): Step => ({ command: '', check: 'exit', pattern: '', retries: 0, fallback: '' });

interface Props {
  item?: TaskItem;
  hosts: CloudHost[];
  close(): void;
  saved(): void;
}

export function TaskEditor({ item, hosts, close, saved }: Props) {
  const [task, setTask] = useState<Task>(item ?? {
    name: '', hostId: '', time: '09:00', offset: 480, enabled: true, steps: [emptyStep()],
  });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const change = (patch: Partial<Task>) => setTask({ ...task, ...patch });
  const [hour, minute] = task.time.split(':');
  const host = hosts.find(h => h.id === task.hostId);
  const steps = task.steps;
  const submit = async () => {
    setBusy(true); setError('');
    try {
      await api(item ? '/api/tasks/' + item.id : '/api/tasks', item ? 'PUT' : 'POST', task);
      saved();
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return <form onSubmit={e => { e.preventDefault(); void submit(); }}>
    <div className="host-form-grid">
      <label>{t('任务名称', 'Name')}<input autoFocus required maxLength={80} placeholder={t('例如，每日服务巡检', 'Daily health check')} value={task.name} onChange={e => change({ name: e.target.value })}/></label>
      <label>{t('目标主机', 'Host')}<select required value={task.hostId} onChange={e => change({ hostId: e.target.value })}>
        <option value="">{t('选择已验证主机', 'Select a verified host')}</option>
        {hosts.map(h => <option key={h.id} value={h.id} disabled={!h.fingerprint || !h.hasCredential}>{h.name} · {h.username}@{h.host}{!h.fingerprint && t('（待验证）', ' (unverified)')}</option>)}
      </select></label>
      <label>{t('每天执行', 'Every day')}<span className="task-time">
        <select aria-label={t('小时', 'Hour')} value={hour} onChange={e => change({ time: e.target.value + ':' + minute })}>{Array.from({ length: 24 }, (_, i) => <option key={i}>{pad(i)}</option>)}</select>
        <b>:</b>
        <select aria-label={t('分钟', 'Minute')} value={minute} onChange={e => change({ time: hour + ':' + e.target.value })}>{Array.from({ length: 12 }, (_, i) => <option key={i}>{pad(i * 5)}</option>)}</select>
      </span></label>
      <label>{t('固定时区', 'Fixed offset')}<select value={task.offset} onChange={e => change({ offset: Number(e.target.value) })}>{offsets.map(n => <option value={n} key={n}>{zone(n)}{n === 480 && t(' 北京时间', ' Beijing')}</option>)}</select></label>
    </div>
    <p className="task-help">{t('每 5 分钟检查一次，实际开始可能延后。关闭页面后仍会执行。', 'Checked every 5 minutes. Starts may be delayed. Runs even with this page closed.')}</p>
    {!host?.fingerprint && <p className="task-help">{t('主机不可选？请先在终端连接，确认并保存主机指纹。', 'Connect in the terminal first to verify and save the host fingerprint.')}</p>}
    <div className="task-bar"><h3>{t('执行流程', 'Workflow')}</h3><span>{steps.length} / 6</span></div>
    <p className="task-help">{t('按顺序独立执行，每步一条单行命令。退出码必须为 0，可额外检查标准输出。', 'One independent command per step, in order. Exit code 0 is required. Optionally check stdout.')}</p>
    {steps.map((step, i) => {
      const update = (values: Partial<Step>) => change({ steps: steps.map((s, j) => i === j ? { ...s, ...values } : s) });
      return <fieldset className="task-step" key={i}>
        <legend>{t('步骤 ', 'Step ')}{i + 1}</legend>
        <div className="host-form-grid">
          <label className="wide">{t('SSH 命令', 'SSH command')}<input className="task-code" required spellCheck={false} maxLength={4096} placeholder="systemctl is-active nginx" value={step.command} onChange={e => update({ command: e.target.value })}/></label>
          <label>{t('成功条件', 'Success check')}<select value={step.check} onChange={e => update({ check: e.target.value as Step['check'] })}>
            <option value="exit">{t('仅退出码', 'Exit code only')}</option><option value="contains">{t('输出包含文本', 'Contains text')}</option><option value="regex">{t('正则表达式', 'Regular expression')}</option>
          </select></label>
          <label>{t('失败后重试', 'Retry on failure')}<select value={step.retries} onChange={e => update({ retries: Number(e.target.value) })}>
            <option value="0">{t('不重试', 'No retries')}</option><option value="1">{t('重试 1 次', 'Retry once')}</option><option value="2">{t('重试 2 次', 'Retry twice')}</option>
          </select></label>
          {step.check !== 'exit' && <label className="wide">{step.check === 'regex' ? t('正则表达式（RE2，多行模式）', 'RE2 pattern, multiline') : t('包含文本（区分大小写）', 'Text, case sensitive')}
            <input className="task-code" required maxLength={160} spellCheck={false} placeholder={step.check === 'regex' ? '^active$' : 'active'} value={step.pattern} onChange={e => update({ pattern: e.target.value })}/></label>}
          <label className="wide">{t('最终失败时执行（可选）', 'On final failure (optional)')}<input className="task-code" spellCheck={false} maxLength={4096} placeholder={t('留空则直接停止', 'Leave blank to stop')} value={step.fallback} onChange={e => update({ fallback: e.target.value })}/></label>
        </div>
        {steps.length > 1 && <div className="task-controls">
          {i > 0 && <button type="button" className="home-text-button" onClick={() => {
            const next = [...steps]; [next[i], next[i - 1]] = [next[i - 1], next[i]]; change({ steps: next });
          }}>{t('上移', 'Move up')}</button>}
          <button type="button" className="home-text-button" onClick={() => change({ steps: steps.filter((_, j) => j !== i) })}>{t('移除步骤', 'Remove step')}</button>
        </div>}
      </fieldset>;
    })}
    <button type="button" className="home-button" disabled={steps.length >= 6} onClick={() => change({ steps: [...steps, emptyStep()] })}>{t('＋ 添加步骤', '+ Add step')}</button>
    <p className="task-help">{t('重试仅针对失败步骤。仍失败时，执行一次备用命令并终止流程。超时、断线或退出码未知时直接停止，避免重复操作。', 'Only the failed step is retried. On final failure the fallback runs once and the workflow stops. Timeout, disconnect or unknown exit status stops immediately.')}</p>
    <div className="task-footer">
      {error && <p role="alert">{error}</p>}
      <div className="task-bar">
        <label className="task-enabled"><input type="checkbox" checked={task.enabled} onChange={e => change({ enabled: e.target.checked })}/>{t('启用任务', 'Enabled')}</label>
        <div className="task-controls"><button className="home-button" type="button" onClick={close}>{t('取消', 'Cancel')}</button>
          <button className="home-button primary" disabled={busy || !host?.fingerprint || !host.hasCredential}>{t('保存任务', 'Save')}</button></div>
      </div>
    </div>
  </form>;
}
