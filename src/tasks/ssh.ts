import { decryptHost, digest } from '../accounts/crypto';
import { readJumpHost, type HostPayload } from '../accounts/hosts';
import { APIError } from '../accounts/http';
import { readKeychainKey } from '../accounts/keychain';
import { SSHConnection, verifyRoute } from '../backend/connection';
import type { SSHClient } from '../ssh/client';
import type { SSHDuplex } from '../ssh/duplex';
import type { Env, SSHConnectionConfig } from '../types';
import { TaskTimeout, type Execute } from './workflow';
import type { CommandResult } from './types';

export async function taskTarget(env: Env, accountId: string, id: string) {
  const row = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
    .bind(id, accountId).first<{ encrypted_payload: string }>();
  if (!row) throw new APIError('目标主机不存在。', 404);
  const target = await decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, id);
  if (!target.fingerprint) throw new APIError('请先在终端连接目标主机并保存指纹。');
  const jump = target.jumpHostId ? await readJumpHost(env, accountId, target.jumpHostId) : undefined;
  const config: SSHConnectionConfig = {
    ...target, type: 'connect', term: target.termType, cols: 80, rows: 24,
    expectedFingerprint: target.fingerprint, jumpHosts: jump ? [jump] : undefined,
  };
  // 凭据轮换不影响任务。换目标、账户、跳板或指纹必须重新确认，避免误在另一台机器上执行。
  const identity = await digest(JSON.stringify([target.jumpHostId, ...[...(config.jumpHosts ?? []), config]
    .map(host => [host.host, host.port, host.username, host.expectedFingerprint])]));
  return { config, identity };
}

export function execCommand(client: SSHClient, command: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const stdout = new TextDecoder();
    const stderr = new TextDecoder();
    const result: CommandResult = { code: null, stdout: '', stderr: '', truncated: false };
    let remaining = 16 * 1024;
    let signaled = false;
    const session = client.createSessionChannel(async (channel, event) => {
      switch (event.type) {
        case 'open': await client.sendEncrypted(channel.buildExecRequest(command)); break;
        case 'success': await client.sendEncrypted(channel.buildEof()); break;
        case 'failure': case 'rejected': reject(new Error('SSH exec rejected')); break;
        case 'data': case 'stderr': {
          const data = event.output.subarray(0, remaining);
          if (data.length !== event.output.length) result.truncated = true;
          remaining -= data.length;
          if (event.type === 'data') result.stdout += stdout.decode(data, { stream: true });
          else result.stderr += stderr.decode(data, { stream: true });
          break;
        }
        case 'exit-status': result.code = event.code; break;
        case 'exit-signal': signaled = true; break;
        case 'close':
          result.stdout += stdout.decode();
          result.stderr += stderr.decode();
          if (signaled) result.code = null;
          resolve(result);
      }
    });
    void session.open().catch(reject);
  });
}

export type Dial = (addresses: string[], port: number) => Promise<SSHDuplex>;

export async function withTaskSSH<T>(env: Env, accountId: string, config: SSHConnectionConfig, dial: Dial,
  work: (execute: Execute) => Promise<T>): Promise<T> {
  for (const host of [...(config.jumpHosts ?? []), config]) {
    if (!host.keychainId) continue;
    const key = await readKeychainKey(env, accountId, host.keychainId);
    host.privateKey = key.privateKey;
    host.keyPassphrase ||= key.passphrase;
  }
  const { addresses, first, jumps } = await verifyRoute(config);
  const socket = await dial(addresses, first.port);
  let disconnected!: () => void;
  const interrupted = new Promise<never>((_, reject) => { disconnected = () => reject(new Error('SSH disconnected')); });
  // 不设置 hostKey 回调，底层仅接受已固定的指纹。每步独立 exec，共用已认证的 SSH 连接。
  const connection = new SSHConnection(socket, config, jumps, { disconnected });
  const deadline = Date.now() + 120_000;
  async function wait<R>(promise: Promise<R>, limit: number) {
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([promise, interrupted, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TaskTimeout()), Math.min(limit, deadline - Date.now()));
      })]);
    } finally { clearTimeout(timer!); }
  }
  try {
    await wait(connection.start(), 30_000);
    return await work(command => {
      if (Date.now() >= deadline) throw new TaskTimeout();
      return wait(execCommand(connection.client, command), 60_000);
    });
  } finally { connection.close(); }
}
