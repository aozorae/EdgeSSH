import { parseConnectMessage, type Env, type SSHJumpHost } from '../types';
import { decryptHost, encryptHost } from './crypto';
import { APIError, json, readJSON } from './http';
import { locateHost, type HostLocation } from './location';
import type { SystemInfo } from '../backend/system-info';
import { isPublicIpLiteral } from '../backend/security';
import { readKeychainKey } from './keychain';

export interface HostPayload {
  name: string;
  group: string;
  host: string;
  port: number;
  username: string;
  authMethod: 'password' | 'publickey';
  password?: string;
  privateKey?: string;
  keychainId?: string;
  jumpHostId?: string;
  keyPassphrase?: string;
  initialCommand: string;
  termType: string;
  encoding: string;
  fingerprint: string;
  location: HostLocation | null;
  locationCheckedAt?: number;
  system?: SystemInfo | null;
}
interface HostRow { id: string; encrypted_payload: string; updated_at: number }

const LOCATION_RETRY_MS = 24 * 60 * 60 * 1000;
const LOCATION_REFRESH_BATCH = 8;

function metadata(id: string, payload: HostPayload, updatedAt: number) {
  const { password, privateKey, keyPassphrase, locationCheckedAt, ...safe } = payload;
  return { ...safe, system: payload.system ?? null, id, updatedAt, hasCredential: password !== undefined || Boolean(privateKey) || Boolean(payload.keychainId) };
}

async function refreshLocation(payload: HostPayload): Promise<void> {
  if (payload.jumpHostId) throw new APIError('请连接目标主机后自动更新出口 IP 的公网定位。');
  payload.location = await locateHost(payload.host);
  payload.locationCheckedAt = Date.now();
}

/** 跳板凭据只在票据所属工作区内解密，目标记录不复制凭据，也不递归解析跳板。 */
export async function readJumpHost(env: Env, accountId: string, id: string): Promise<SSHJumpHost> {
  const row = await env.DB.prepare('SELECT encrypted_payload FROM hosts WHERE id = ? AND account_id = ?')
    .bind(id, accountId).first<HostRow>();
  if (!row) throw new APIError('跳板机不存在，请重新选择。', 404);
  const jump = await decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, id);
  if (jump.jumpHostId || !jump.fingerprint) throw new APIError('请选择已保存指纹的直连跳板机。');
  const { host, port, username, authMethod, password, privateKey, keychainId, keyPassphrase } = jump;
  return { host, port, username, authMethod, password, privateKey, keychainId, keyPassphrase, expectedFingerprint: jump.fingerprint };
}

async function assertNotUsedAsJump(env: Env, accountId: string, id: string): Promise<void> {
  const rows = await env.DB.prepare('SELECT id, encrypted_payload FROM hosts WHERE account_id = ?').bind(accountId).all<HostRow>();
  const refs = await Promise.all(rows.results.map(row =>
    decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, row.id)));
  if (refs.some(host => host.jumpHostId === id)) throw new APIError('该主机仍被用作跳板，请先修改关联主机。', 409);
}

function text(body: Record<string, unknown>, key: string, max: number, fallback = ''): string {
  const value = body[key] ?? fallback;
  if (typeof value !== 'string' || value.length > max) throw new APIError(`${key} 格式无效。`);
  return value;
}

function systemInfo(body: Record<string, unknown>): SystemInfo {
  const family = body.family;
  if (!['linux', 'darwin', 'freebsd', 'windows', 'unknown'].includes(String(family))) throw new APIError('系统类型无效。');
  return {
    family: family as SystemInfo['family'],
    distribution: text(body, 'distribution', 40).toLowerCase(),
    name: text(body, 'name', 120),
    version: text(body, 'version', 80),
    architecture: text(body, 'architecture', 32),
  };
}

function validate(body: Record<string, unknown>, previous?: HostPayload): HostPayload {
  const authMethod = body.authMethod;
  const credential = authMethod === 'publickey'
    ? body.keychainId !== undefined ? { keychainId: body.keychainId, ...(body.privateKey !== undefined ? { privateKey: body.privateKey } : {}) }
      : body.privateKey !== undefined ? { privateKey: body.privateKey }
        : previous?.keychainId ? { keychainId: previous.keychainId } : { privateKey: previous?.privateKey }
    : { password: body.password ?? (previous && previous.authMethod === authMethod ? previous.password : undefined) };
  // 只有沿用同一私钥或密钥引用时才保留旧口令；更换凭据后不能把旧口令套给新密钥。
  const sameCredential = previous?.authMethod === 'publickey'
    && ('keychainId' in credential ? credential.keychainId === previous.keychainId
      : !previous.keychainId && credential.privateKey === previous.privateKey);
  const keyPassphrase = authMethod === 'publickey'
    ? ((typeof body.keyPassphrase === 'string' ? body.keyPassphrase : sameCredential ? previous?.keyPassphrase : undefined) || undefined)
    : undefined;
  let connection;
  // 旧版编辑器没有此字段，不能因缺省值把内网域名改为直连。显式空字符串才清除跳板。
  const jumpHostId = body.jumpHostId === undefined ? previous?.jumpHostId : body.jumpHostId;
  try {
    connection = parseConnectMessage({
      type: 'connect', host: body.host, port: body.port, username: body.username, authMethod, ...credential,
      ...(keyPassphrase !== undefined ? { keyPassphrase } : {}),
      term: body.termType, expectedFingerprint: body.fingerprint || undefined,
      ...(jumpHostId !== undefined && jumpHostId !== '' ? { jumpHostId } : {}),
    });
  } catch { throw new APIError('请检查主机地址、端口、用户名、凭据和指纹格式。'); }
  if (connection.port === 25) throw new APIError('不支持端口 25。');
  const encoding = text(body, 'encoding', 20, 'utf-8');
  if (!['utf-8', 'gb18030', 'big5'].includes(encoding.toLowerCase())) throw new APIError('不支持此终端编码。');
  const sameTarget = previous?.host === connection.host && previous.jumpHostId === connection.jumpHostId
    && (!connection.jumpHostId || previous.port === connection.port);
  return {
    name: text(body, 'name', 80, connection.host).trim() || connection.host,
    group: text(body, 'group', 40, '个人').trim() || '个人',
    host: connection.host, port: connection.port, username: connection.username,
    authMethod: connection.authMethod, password: connection.password, privateKey: connection.privateKey,
    keychainId: connection.keychainId, jumpHostId: connection.jumpHostId,
    keyPassphrase: connection.keyPassphrase,
    initialCommand: text(body, 'initialCommand', 4096), termType: connection.term,
    encoding, fingerprint: connection.expectedFingerprint ?? '', location: sameTarget ? previous.location : null,
    locationCheckedAt: sameTarget ? previous.locationCheckedAt : undefined,
    system: sameTarget ? previous.system ?? null : null,
  };
}

export async function hostsRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  const match = /^\/api\/hosts(?:\/([a-f0-9-]{36})(?:\/(credentials|location|system))?)?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id, action] = match;
  if (!id && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM hosts WHERE account_id = ? ORDER BY updated_at DESC')
      .bind(accountId).all<HostRow>();
    const records = await Promise.all(rows.results.map(async (row) => ({
      row, payload: await decryptHost<HostPayload>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, row.id),
    })));
    const retryBefore = Date.now() - LOCATION_RETRY_MS;
    const stale = records.filter(({ payload }) => !payload.jumpHostId && !payload.location && (payload.locationCheckedAt ?? 0) < retryBefore)
      .slice(0, LOCATION_REFRESH_BATCH);
    if (stale.length) {
      // 每次列表最多回填少量旧记录，避免大账户刷新时同时发起过多外部查询。
      await Promise.all(stale.map(async ({ row, payload }) => {
        await refreshLocation(payload);
        row.encrypted_payload = await encryptHost(payload, env.ENCRYPTION_KEY, accountId, row.id);
      }));
      // 定位请求期间用户可能已改用跳板，旧结果不能覆盖新路由。
      await env.DB.batch(stale.map(({ row }) => env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(row.encrypted_payload, row.id, accountId, row.updated_at)));
    }
    return json({ hosts: records.map(({ row, payload }) => metadata(row.id, payload, row.updated_at)) });
  }
  let previous: HostPayload | undefined;
  let previousRow: HostRow | undefined;
  if (id) {
    const row = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM hosts WHERE id = ? AND account_id = ?')
      .bind(id, accountId).first<HostRow>();
    if (!row) throw new APIError('主机不存在。', 404);
    previousRow = row;
    if (request.method === 'DELETE' && !action) {
      await assertNotUsedAsJump(env, accountId, id);
      await env.DB.prepare('DELETE FROM hosts WHERE id = ? AND account_id = ?').bind(id, accountId).run();
      return json({ ok: true });
    }
    previous = await decryptHost<HostPayload>(previousRow.encrypted_payload, env.ENCRYPTION_KEY, accountId, id);
    if (action === 'credentials' && request.method === 'POST') {
      // 拒绝不认识跳板的旧客户端，避免后续按直连解析内部主机名。
      if (previous.jumpHostId && (await readJSON(request)).jumpHostId !== previous.jumpHostId) {
        throw new APIError('请更新客户端并刷新跳板配置。', 409);
      }
      return json({ password: previous.password, privateKey: previous.privateKey, keychainId: previous.keychainId, keyPassphrase: previous.keyPassphrase });
    }
    if ((action === 'location' || action === 'system') && request.method === 'POST') {
      if (action === 'location') await refreshLocation(previous);
      else {
        const body = await readJSON(request);
        // 系统和出口位置共用一次密文写入，避免两个异步请求覆盖彼此的结果。
        if (body.exitIp !== undefined) {
          if (!previous.jumpHostId || previous.jumpHostId !== body.jumpHostId || previousRow.updated_at !== body.updatedAt) {
            throw new APIError('主机已更改，请重新连接。', 409);
          }
          if (!isPublicIpLiteral(body.exitIp)) throw new APIError('出口 IP 格式无效。');
          const location = await locateHost(body.exitIp);
          if (location) {
            previous.location = location;
            previous.locationCheckedAt = Date.now();
          }
        }
        if (body.family !== undefined || body.exitIp === undefined) previous.system = systemInfo(body);
      }
      const encrypted = await encryptHost(previous, env.ENCRYPTION_KEY, accountId, id);
      const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ? WHERE id = ? AND account_id = ? AND updated_at = ?')
        .bind(encrypted, id, accountId, previousRow.updated_at).run();
      if (!result.meta.changes) throw new APIError('主机已更改，请刷新列表。', 409);
      return json({ host: metadata(id, previous, previousRow.updated_at) });
    }
  }
  if (action || (id ? request.method !== 'PUT' : request.method !== 'POST')) throw new APIError('不支持此请求方法。', 405);
  const payload = validate(await readJSON(request), previous);
  if (payload.keychainId) await readKeychainKey(env, accountId, payload.keychainId);
  const hostId = id ?? crypto.randomUUID();
  if (id && previous?.fingerprint && !previous.jumpHostId && (payload.jumpHostId || !payload.fingerprint)) {
    await assertNotUsedAsJump(env, accountId, id);
  }
  if (payload.jumpHostId) {
    if (payload.jumpHostId === hostId) throw new APIError('不能选择主机自身作为跳板。');
    await readJumpHost(env, accountId, payload.jumpHostId);
  } else if (!payload.location) {
    await refreshLocation(payload);
  }
  const encrypted = await encryptHost(payload, env.ENCRYPTION_KEY, accountId, hostId);
  const now = Date.now();
  if (id) {
    const result = await env.DB.prepare('UPDATE hosts SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?')
      .bind(encrypted, now, id, accountId).run();
    if (!result.meta.changes) throw new APIError('主机已被删除，请刷新列表。', 404);
  } else {
    // 在同一 SQL 语句里检查配额，避免并发新增绕过限制，也限制列表解密的 CPU 开销。
    const result = await env.DB.prepare(`INSERT INTO hosts(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM hosts WHERE account_id = ?) < 200`)
      .bind(hostId, accountId, encrypted, now, accountId).run();
    if (!result.meta.changes) throw new APIError('第一版每个账户最多保存 200 台主机。', 409);
  }
  return json({ host: metadata(hostId, payload, now) }, id ? 200 : 201);
}
