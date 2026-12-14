// Run explicitly with: node --test tests/ssh-kex.integration.mjs
// Exercise the Workers runtime too: EDGESSH_TEST_WORKERD=1 node --test tests/ssh-kex.integration.mjs
// Uses an isolated loopback OpenSSH daemon and disposable keys, never the user's sshd.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { access, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createConnection, createServer } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const sshd = process.env.EDGESSH_TEST_SSHD || '/usr/sbin/sshd';
const hybrid = 'mlkem768x25519-sha256';
const legacy = ['curve25519-sha256', 'ecdh-sha2-nistp256'];
const useWorkerd = process.env.EDGESSH_TEST_WORKERD === '1';
let skip;
try {
  if (process.platform === 'win32') throw new Error('requires Unix OpenSSH');
  await access(sshd);
  const keygen = spawnSync('ssh-keygen', ['-?'], { stdio: 'ignore' });
  if (keygen.error) throw keygen.error;
} catch (error) {
  if (error.code === 'ENOENT' || process.platform === 'win32') skip = 'requires sshd and ssh-keygen';
}
let nativeHybrid = useWorkerd;
if (!skip && !useWorkerd && typeof crypto.subtle.decapsulateBits === 'function') {
  try {
    await crypto.subtle.generateKey('ML-KEM-768', false, ['decapsulateBits']);
    nativeHybrid = true;
  } catch { /* Node 22 can still exercise the legacy algorithms. */ }
}

async function freePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return port;
}

async function startOpenSSH(directory, algorithms, transport = []) {
  const port = await freePort();
  const config = join(directory, 'sshd_config');
  await writeFile(config, [
    `Port ${port}`,
    'ListenAddress 127.0.0.1',
    `HostKey "${join(directory, 'host-key')}"`,
    `PidFile "${join(directory, 'sshd.pid')}"`,
    `AuthorizedKeysFile "${join(directory, 'authorized_keys')}"`,
    `AllowUsers ${userInfo().username}`,
    'StrictModes no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'UsePAM no',
    'PermitRootLogin prohibit-password',
    'LogLevel DEBUG1',
    ...transport,
    `KexAlgorithms ${algorithms.join(',')}`,
    '',
  ].join('\n'));
  const child = spawn(sshd, ['-D', '-e', '-f', config], { stdio: ['ignore', 'ignore', 'pipe'] });
  let logs = '';
  child.stderr.on('data', value => { logs += value; });
  const exited = new Promise(resolve => { child.once('exit', resolve); child.once('error', resolve); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`OpenSSH did not start: ${logs}`)), 5000);
    const onData = () => { if (logs.includes('Server listening on')) finish(); };
    const onExit = () => finish(new Error(`OpenSSH exited before listening: ${logs}`));
    const onError = error => finish(error);
    function finish(error) {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      child.off('error', onError);
      if (error) reject(error); else resolve();
    }
    child.stderr.on('data', onData);
    child.once('exit', onExit);
    child.once('error', onError);
  });
  try { await ready; } catch (error) { child.kill(); throw error; }
  return {
    port,
    logs: () => logs,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    },
  };
}

test(`SSHSession in ${useWorkerd ? 'workerd' : 'Node'} interoperates with OpenSSH hybrid and legacy key exchanges`, { skip, timeout: 90_000 }, async t => {
  const bundle = await build({
    stdin: {
      contents: "export * from './src/backend/session.ts'; export { parseConnectMessage } from './src/types.ts';",
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  const { SSHSession, parseConnectMessage } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
  );
  const directory = await mkdtemp(join(tmpdir(), 'edgessh-kex-'));
  const key = join(directory, 'user-key');
  const hostKey = join(directory, 'host-key');
  let mf;
  try {
    if (useWorkerd) {
      const workerBundle = await build({
        stdin: {
          contents: `
            import { connect } from 'cloudflare:sockets';
            import { SSHSession } from './src/backend/session.ts';
            import { parseConnectMessage } from './src/types.ts';
            export default {
              async fetch(request) {
                const config = parseConnectMessage(await request.json());
                const socket = connect({ hostname: config.host, port: config.port });
                const messages = [];
                let finish;
                const closed = new Promise(resolve => { finish = resolve; });
                let session;
                const ws = {
                  readyState: WebSocket.OPEN,
                  send(raw) {
                    const message = JSON.parse(raw);
                    messages.push(message);
                    if (message.type === 'host_key' && !message.trusted) {
                      queueMicrotask(() => session.handleClientMessage(JSON.stringify({ type: 'host_key_decision', fingerprint: message.fingerprint, accept: false })));
                    }
                  },
                  close(code) { this.readyState = WebSocket.CLOSED; finish(code); }
                };
                session = new SSHSession(ws, socket, config);
                try {
                  await session.start();
                  const code = await closed;
                  return Response.json({ code, messages });
                } finally {
                  session.close(true);
                  await socket.closed.catch(() => {});
                }
              }
            }`,
          resolveDir: root, loader: 'ts',
        },
        bundle: true, format: 'esm', platform: 'neutral', write: false, external: ['cloudflare:sockets'],
      });
      const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
      const options = {
        modules: true, script: workerBundle.outputFiles[0].text,
        compatibilityDate: '2026-07-01', compatibilityFlags: ['webcrypto_modern_algorithms'],
      };
      mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
      await mf.ready;
    }
    for (const path of [key, hostKey]) execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path]);
    await writeFile(join(directory, 'authorized_keys'), `restrict ${await readFile(`${key}.pub`, 'utf8')}`);
    const privateKey = await readFile(key, 'utf8');
    const hostBlob = Buffer.from((await readFile(`${hostKey}.pub`, 'utf8')).trim().split(/\s+/)[1], 'base64');
    const fingerprint = `SHA256:${createHash('sha256').update(hostBlob).digest('base64').replace(/=+$/, '')}`;

    async function connect(server, expectedFingerprint = fingerprint) {
      const config = parseConnectMessage({
        type: 'connect', host: '127.0.0.1', port: server.port,
        username: userInfo().username, authMethod: 'publickey', privateKey,
        expectedFingerprint, mode: 'exec', command: "printf 'edgessh-kex-ok'", timeoutMs: 10_000,
      });
      if (mf) {
        const response = await mf.dispatchFetch('http://localhost/', { method: 'POST', body: JSON.stringify(config) });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      }
      const connection = createConnection(server.port, '127.0.0.1');
      await once(connection, 'connect');
      const messages = [];
      const closed = Promise.withResolvers();
      let session;
      const ws = {
        readyState: WebSocket.OPEN,
        send(value) {
          const message = JSON.parse(value);
          messages.push(message);
          if (message.type === 'host_key' && !message.trusted) {
            // Match the CLI policy: an unexpected host key is never auto-accepted.
            queueMicrotask(() => { void session.handleClientMessage(JSON.stringify({ type: 'host_key_decision', fingerprint: message.fingerprint, accept: false })); });
          }
        },
        close(code) { this.readyState = WebSocket.CLOSED; closed.resolve(code); },
      };
      session = new SSHSession(ws, {
        readable: Readable.toWeb(connection),
        writable: Writable.toWeb(connection),
        close() { connection.destroy(); },
      }, config);
      try {
        await session.start();
        const code = await closed.promise;
        return { code, messages };
      } finally {
        session.close(true);
        connection.destroy();
      }
    }

    for (const [description, algorithms, expected, transport] of [
      ['prefers hybrid even when the server lists legacy algorithms first', [...legacy, hybrid], hybrid],
      ['connects when the server requires hybrid', [hybrid], hybrid],
      ['GCM ignores a disjoint MAC list', [legacy[0]], legacy[0], ['Ciphers aes128-gcm@openssh.com', 'MACs hmac-sha1']],
      ['CTR with SHA-256 EtM', [legacy[0]], legacy[0], ['Ciphers aes128-ctr', 'MACs hmac-sha2-256-etm@openssh.com']],
      ['hybrid with CTR and SHA-512 EtM', [hybrid], hybrid, ['Ciphers aes256-ctr', 'MACs hmac-sha2-512-etm@openssh.com']],
      ['CTR with standard HMAC', [legacy[0]], legacy[0], ['Ciphers aes128-ctr', 'MACs hmac-sha2-256']],
      ['falls back when the server offers only X25519', [legacy[0]], legacy[0]],
      ['falls back when the server offers only P-256', [legacy[1]], legacy[1]],
    ]) {
      await t.test(description, { skip: expected === hybrid && !nativeHybrid ? 'requires Node with native ML-KEM Web Crypto' : false }, async () => {
        const server = await startOpenSSH(directory, algorithms, transport);
        try {
          const result = await connect(server);
          assert.equal(result.code, 1000, JSON.stringify(result.messages));
          assert.equal(result.messages.some(message => message.type === 'error'), false);
          assert.deepEqual(result.messages.find(message => message.type === 'exec_result'), { type: 'exec_result', exitCode: 0, signal: null });
          const stdout = result.messages.filter(message => message.type === 'exec_output' && message.stream === 'stdout')
            .map(message => Buffer.from(message.data, 'base64').toString()).join('');
          assert.equal(stdout, 'edgessh-kex-ok');
          assert.ok(server.logs().includes(`kex: algorithm: ${expected}`), server.logs());
        } finally { await server.close(); }
      });
    }
    await t.test('hybrid still rejects a changed host key before authentication', { skip: !nativeHybrid }, async () => {
      const server = await startOpenSSH(directory, [hybrid]);
      try {
        const result = await connect(server, `SHA256:${'A'.repeat(43)}`);
        assert.equal(result.code, 4001, JSON.stringify(result.messages));
        assert.equal(result.messages.some(message => message.type === 'ready'), false);
        assert.equal(result.messages.at(-1).retryable, false);
        assert.equal(server.logs().includes('userauth-request'), false, 'credentials must not be sent to an untrusted host');
      } finally { await server.close(); }
    });
  } finally {
    await mf?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
