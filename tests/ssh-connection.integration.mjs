// 独立 SSH 服务只监听本机，真实交换版本、密钥和凭据，跳板只转发到下一台测试服务。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { build } from 'esbuild';
import ssh2 from '../cli/node_modules/ssh2/lib/index.js';

const bundle = await build({ stdin: { contents: `export * from './src/backend/session.ts';
  export * from './src/tasks/ssh.ts'; export * from './src/tasks/workflow.ts';`, resolveDir: process.cwd() },
  bundle: true, format: 'esm', platform: 'neutral', write: false });
const { SSHSession, withTaskSSH, runWorkflow } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

// Windows 上主动断开嵌套连接时，另一端可能在最后一帧写完前收到 TCP 重置。
function checkDisconnect(error) {
  if (!['ECONNRESET', 'ECONNABORTED', 'EPIPE'].includes(error.code)) throw error;
}

async function server(t, name, onAuth, next) {
  const key = ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 });
  const fingerprint = 'SHA256:' + createHash('sha256').update(Buffer.from(key.public.split(' ')[1], 'base64')).digest('base64').replace(/=+$/, '');
  const connections = new Set();
  const actions = [];
  const received = createHash('sha256');
  let size = 0;
  const listener = new ssh2.Server({ hostKeys: [key.private] }, client => {
    connections.add(client);
    client.on('error', checkDisconnect);
    client.on('close', () => connections.delete(client));
    client.on('authentication', ctx => {
      assert.equal(ctx.username, name);
      assert.equal(ctx.password, name + '-test');
      actions.push('auth');
      onAuth(ctx);
    });
    client.on('tcpip', (accept, reject, info) => {
      actions.push('direct-tcpip');
      assert.equal(info.destIP, next.config.host);
      assert.equal(info.destPort, next.port);
      const socket = createConnection(next.port, '127.0.0.1', () => {
        const channel = accept();
        channel.on('error', checkDisconnect);
        channel.pipe(socket).pipe(channel);
        channel.on('close', () => socket.destroy());
      });
      socket.on('error', checkDisconnect);
    });
    client.on('session', accept => {
      actions.push('session');
      const session = accept();
      session.on('pty', accept => accept());
      session.on('shell', accept => {
        actions.push('shell');
        accept().on('error', checkDisconnect);
      });
      session.on('sftp', accept => {
        const stream = accept();
        stream.on('REALPATH', id => stream.name(id, [{ filename: '/', longname: '/', attrs: {} }]));
        stream.on('OPEN', id => stream.handle(id, Buffer.from('file')));
        stream.on('WRITE', (id, handle, offset, data) => {
          assert.equal(offset, size);
          size += data.length;
          received.update(data);
          stream.status(id, 0);
        });
        stream.on('CLOSE', id => stream.status(id, 0));
      });
      session.on('exec', (accept, reject, info) => {
        if (info.command.includes('__EDGESSH_EXIT_IP__')) {
          assert.match(info.command, /https:\/\/api64\.ipify\.org/);
          assert.doesNotMatch(info.command, /db\.private/);
          actions.push('probe');
          const stream = accept();
          stream.write('__EDGESSH_KERNEL__=Linux\n__EDGESSH_EXIT_IP__=8.8.');
          stream.end('8.8\n');
          return;
        }
        assert.equal(info.command, 'fixture');
        actions.push('exec');
        const stream = accept();
        stream.write('nested-ok');
        stream.exit(0);
        stream.end();
      });
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    const stopped = once(listener, 'close');
    for (const client of connections) client.end();
    listener.close();
    await stopped;
  });
  const port = listener.address().port;
  const config = { host: '127.0.0.1', port, username: name, authMethod: 'password', password: name + '-test', expectedFingerprint: fingerprint };
  return { port, config, actions, received, rekey: () => [...connections][0].rekey() };
}

async function connect(t, target, hops, mode = { mode: 'exec', command: 'fixture', timeoutMs: 8000 }) {
  const socket = createConnection((hops[0] ?? target).port, '127.0.0.1');
  await once(socket, 'connect');
  const closed = Promise.withResolvers();
  const messages = [];
  const session = new SSHSession({
    readyState: WebSocket.OPEN,
    send: value => messages.push(JSON.parse(value)),
    close: code => closed.resolve(code),
  }, {
    readable: Readable.toWeb(socket), writable: Writable.toWeb(socket), close: () => socket.destroy(),
  }, { ...target.config, ...mode },
  hops.map((hop, i) => ({ config: hop.config, nextAddress: (hops[i + 1] ?? target).config.host })));
  t.after(() => session.close(true));
  return { session, messages, closed: closed.promise };
}

for (const count of [0, 1, 2]) {
  test('SSH exec waits for final authentication through ' + count + ' jump hosts', { timeout: 12000 }, async t => {
    const auth = Promise.withResolvers();
    const target = await server(t, 'target', auth.resolve);
    if (count) target.config.host = 'db.private.example';
    const hops = [];
    for (let i = 0; i < count; i++) hops.unshift(await server(t, 'hop' + i, ctx => ctx.accept(), hops[0] ?? target));
    const { session, messages, closed } = await connect(t, target, hops);
    let started = false;
    const start = session.start().then(() => { started = true; });
    const ctx = await Promise.race([auth.promise, start.then(() => assert.fail('premature start'))]);
    assert.equal(started, false);
    assert.equal(messages.some(m => m.type === 'ready' || m.type.endsWith('_attach')), false);
    assert.deepEqual(messages.filter(m => m.type === 'host_key').map(m => m.fingerprint), [target.config.expectedFingerprint]);
    ctx.accept();
    await start;
    assert.equal(await closed, 1000);
    assert.deepEqual(target.actions, ['auth', 'session', 'exec']);
    for (const hop of hops) assert.deepEqual(hop.actions, ['auth', 'direct-tcpip']);
    assert.equal(messages.filter(m => m.type === 'ready').length, 1);
    assert.equal(Buffer.from(messages.find(m => m.type === 'exec_output').data, 'base64').toString(), 'nested-ok');
    assert.equal(messages.find(m => m.type === 'exec_result').exitCode, 0);
  });
}

test('定时工作流通过跳板复用一次认证，分步执行并校验输出', { timeout: 12000 }, async t => {
  const target = await server(t, 'target', ctx => ctx.accept());
  target.config.host = 'db.private.example';
  const jump = await server(t, 'jump', ctx => ctx.accept(), target);
  const dial = async (addresses, port) => {
    assert.deepEqual(addresses, ['8.8.8.8']);
    assert.equal(port, jump.port);
    const socket = createConnection(port, '127.0.0.1');
    await once(socket, 'connect');
    return { readable: Readable.toWeb(socket), writable: Writable.toWeb(socket), close: () => socket.destroy() };
  };
  const config = { ...target.config, jumpHosts: [{ ...jump.config, host: '8.8.8.8' }] };
  const step = { command: 'fixture', retries: 0, check: 'regex', pattern: '^nested-ok$', fallback: '' };
  const log = [];
  const ok = await withTaskSSH({}, 'admin', config, dial, execute =>
    runWorkflow([step, { ...step, check: 'contains', pattern: 'ok' }], execute, async a => log.push(a)));
  assert.equal(ok, true);
  assert.deepEqual(log.map(a => [a.code, a.stdout]), [[0, 'nested-ok'], [0, 'nested-ok']]);
  assert.deepEqual(target.actions, ['auth', 'session', 'exec', 'session', 'exec']);
  assert.deepEqual(jump.actions, ['auth', 'direct-tcpip']);
});

test('跳板终端就绪后仅在最终目标上查询出口 IP，探测输出不进入终端', { timeout: 12000 }, async t => {
  const target = await server(t, 'target', ctx => ctx.accept());
  target.config.host = 'db.private.example';
  const jump = await server(t, 'jump', ctx => ctx.accept(), target);
  const { session, messages } = await connect(t, target, [jump], { jumpHostId: crypto.randomUUID(), probeExitIp: true });
  await session.start();
  for (let i = 0; i < 100 && !messages.some(m => m.type === 'system_info'); i++) await delay(50);
  const probe = messages.find(m => m.type === 'system_info');
  assert.equal(probe?.exitIp, '8.8.8.8');
  assert.equal(probe.system.family, 'linux');
  assert.deepEqual(messages.filter(m => m.type !== 'status').map(m => m.type), ['host_key', 'ready', 'system_info']);
  assert.deepEqual(jump.actions, ['auth', 'direct-tcpip']);
  assert.deepEqual(target.actions, ['auth', 'session', 'shell', 'session', 'probe']);
  session.close(true);
});

for (const layer of ['jump', 'target']) {
  test('server rekey on ' + layer + ' ends the nested session without reporting success', { timeout: 10_000 }, async t => {
    const target = await server(t, 'target', ctx => ctx.accept());
    const jump = await server(t, 'jump', ctx => ctx.accept(), target);
    const { session, messages, closed } = await connect(t, target, [jump], { mode: 'sftp' });
    await session.start();
    (layer === 'jump' ? jump : target).rekey();
    assert.equal(await closed, 1011);
    assert.match(messages.at(-1).message, /rekey/);
  });
}

test('ProxyJump SFTP transfers across SSH windows and survives idle time', { timeout: 240_000 }, async t => {
  const target = await server(t, 'target', ctx => ctx.accept());
  target.config.host = 'storage.corp.internal';
  const jump = await server(t, 'jump', ctx => ctx.accept(), target);
  const { session } = await connect(t, target, [jump], { mode: 'sftp' });
  await session.start();
  const ready = Promise.withResolvers();
  let last;
  session.attachSFTPWebSocket({ readyState: WebSocket.OPEN, close() {}, send(value) {
    last = JSON.parse(value);
    if (last.type === 'sftp_ready') ready.resolve();
    if (last.type === 'sftp_error') ready.reject(new Error(last.message));
  } });
  const control = type => session.handleSFTPClientMessage(JSON.stringify({ type, requestId: 'upload', path: '/fixture', size, overwrite: false }));
  // 常规测试也跨越多次窗口调整，完整模式额外跨越 HTTP 的 60 秒空闲线和 64 MiB 边界。
  const long = process.env.EDGESSH_LONG_TEST === '1';
  const size = (long ? 65 : 5) * 1024 * 1024 + 113;
  await control('sftp_init');
  await ready.promise;
  if (long) await delay(65_000);
  await control('sftp_upload_start');
  assert.equal(last.type, 'sftp_upload_ready', last.message);
  const sent = createHash('sha256');
  for (let offset = 0; offset < size; offset += 65536) {
    const data = new Uint8Array(Math.min(size - offset, 65536)).fill(offset / 65536);
    sent.update(data);
    await session.handleSFTPClientMessage(data.buffer);
    assert.equal(last.loaded, offset + data.length, last.message);
  }
  await control('sftp_upload_end');
  assert.equal(last.type, 'sftp_upload_complete', last.message);
  assert.equal(target.received.digest('hex'), sent.digest('hex'));
  session.close(true);
});

test('a mismatched jump fingerprint stops before authentication or target connection', { timeout: 10000 }, async t => {
  const target = await server(t, 'target', ctx => ctx.accept());
  const jump = await server(t, 'jump', ctx => ctx.accept(), target);
  jump.config.expectedFingerprint = target.config.expectedFingerprint;
  const { session, messages, closed } = await connect(t, target, [jump]);
  await assert.rejects(session.start(), { name: 'SSHAuthDefectError' });
  assert.equal(await closed, 4001);
  assert.deepEqual(jump.actions, []);
  assert.deepEqual(target.actions, []);
  assert.deepEqual(messages.map(m => m.type), ['error']);
});
