import { RE2JS } from 're2js';
import { APIError } from '../accounts/http';
import type { Attempt, CommandResult, Step, Task } from './types';

function command(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || /[\0\r\n]/.test(value) || new TextEncoder().encode(value).length > 4096) {
    throw new APIError('每条命令限单行，最多 4096 字节。多条命令请添加步骤。');
  }
  return value;
}

function expression(pattern: string) {
  // 后台处理不可信的远端输出，使用线性时间的 RE2 语法，避免回溯耗尽 Worker CPU。
  try { return RE2JS.compile(pattern, RE2JS.MULTILINE); }
  catch { throw new APIError('正则表达式无效，请使用 RE2 语法，不支持前后查找和反向引用。'); }
}

function validateStep(value: unknown): Step {
  if (!value || typeof value !== 'object') throw new APIError('步骤格式无效。');
  const step = value as Step;
  const { check, retries } = step;
  if (!['exit', 'contains', 'regex'].includes(check) || !Number.isInteger(retries) || retries < 0 || retries > 2) {
    throw new APIError('请检查成功条件和重试次数。');
  }
  const pattern = check === 'exit' ? '' : step.pattern;
  if (typeof pattern !== 'string' || pattern.length > 160 || (check !== 'exit' && !pattern.trim())) {
    throw new APIError('请输入 1 到 160 个字符的匹配条件。');
  }
  if (check === 'regex') expression(pattern);
  return { command: command(step.command), check, pattern, retries, fallback: step.fallback === '' ? '' : command(step.fallback) };
}

export function validateTask(body: Record<string, unknown>): Task {
  const { name, hostId, enabled, time, offset, steps } = body;
  if (typeof name !== 'string' || !name.trim() || name.length > 80 || typeof enabled !== 'boolean'
    || typeof hostId !== 'string' || !/^[a-f0-9-]{36}$/.test(hostId)) throw new APIError('请检查任务名称和目标主机。');
  if (typeof time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5][05]$/.test(time)
    || typeof offset !== 'number' || !Number.isInteger(offset) || offset < -720 || offset > 840 || offset % 15 !== 0) {
    throw new APIError('请选择有效时区和 5 分钟整档时间。');
  }
  if (!Array.isArray(steps) || !steps.length || steps.length > 6) throw new APIError('每个任务支持 1 到 6 个步骤。');
  return { name: name.trim(), hostId, enabled, time, offset, steps: steps.map(validateStep) };
}

export function utcMinute(task: Pick<Task, 'time' | 'offset'>): number {
  const [hours, minutes] = task.time.split(':').map(Number);
  return (hours * 60 + minutes - task.offset + 1440) % 1440;
}

function checkResult(step: Step, result: CommandResult): Attempt['outcome'] {
  if (result.code === null) return 'connection';
  if (result.code !== 0) return 'exit';
  if (step.check === 'exit') return 'success';
  if (result.truncated) return 'overflow';
  const matched = step.check === 'contains' ? result.stdout.includes(step.pattern)
    : expression(step.pattern).matcher(result.stdout).find();
  return matched ? 'success' : 'mismatch';
}

export type Execute = (command: string) => Promise<CommandResult>;

export async function runWorkflow(steps: Step[], execute: Execute, record: (attempt: Attempt) => Promise<void>) {
  async function run(step: Step, index: number, attempt: number, fallback: boolean) {
    const startedAt = Date.now();
    const command = fallback ? step.fallback : step.command;
    let result: CommandResult;
    let outcome: Attempt['outcome'];
    try {
      result = await execute(command);
      outcome = checkResult(fallback ? { ...step, check: 'exit' } : step, result);
    } catch (error) {
      outcome = error instanceof TaskTimeout ? 'timeout' : 'connection';
      result = { code: null, stdout: '', stderr: '', truncated: false };
    }
    const { stdout, stderr, code } = result;
    await record({ step: index + 1, attempt, fallback, command, startedAt, finishedAt: Date.now(), outcome, code,
      check: fallback ? 'exit' : step.check, pattern: fallback ? '' : step.pattern,
      stdout: stdout.slice(0, 2048), stderr: stderr.slice(0, 2048),
      truncated: result.truncated || stdout.length > 2048 || stderr.length > 2048 });
    return outcome;
  }

  for (const [index, step] of steps.entries()) {
    for (let i = 0; i <= step.retries; i++) {
      const outcome = await run(step, index, i + 1, false);
      if (outcome === 'success') break;
      // 断线或未收到退出码时远端可能仍在执行，不能盲目重复有副作用的命令。
      if (outcome === 'connection' || outcome === 'timeout') return false;
      if (i === step.retries) {
        if (step.fallback) await run(step, index, 1, true);
        return false;
      }
    }
  }
  return true;
}

export class TaskTimeout extends Error {}
