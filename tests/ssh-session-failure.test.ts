import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { concat, encodeString } from '../src/ssh/utils.ts';

// 与 Worker 构建一样解析扩展名省略的导入，在内存中测试真实会话代码。
const result = await build({
  stdin: {
    contents: "export * from './src/backend/session.ts'; export { KEXInitBuilder } from './src/ssh/kex.ts'; export { SSHPacketBuilder } from './src/ssh/packet.ts';",
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { KEXInitBuilder, SSHSession, SSHAuthDefectError, SSHKeyExchangeError, SSHPacketBuilder } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`
);

function fixture(authMethod = 'password', mode?: string) {
  const messages: any[] = [];
  const closes: number[] = [];
  let tcpClosed = false;
  const ws = { readyState: WebSocket.OPEN, send: (raw: string) => messages.push(JSON.parse(raw)), close: (code: number) => closes.push(code) };
  let controller: ReadableStreamDefaultController<Uint8Array>;
  const socket = {
    readable: new ReadableStream<Uint8Array>({ start(value) { controller = value; } }),
    close() { tcpClosed = true; },
  };
  const config = { host: '192.0.2.10', port: 22, username: 'root', authMethod, password: 'test-only', privateKey: 'test-only', mode };
  const session = new SSHSession(ws, socket, config);
  session.phase = 'auth';
  session.authRequestSent = true;
  return { session, config, messages, closes, push: (data: Uint8Array) => controller!.enqueue(data), tcpClosed: () => tcpClosed };
}

function authFailure(methods: string) {
  const value = new TextEncoder().encode(methods);
  const payload = new Uint8Array(value.length + 6);
  payload[0] = 51;
  new DataView(payload.buffer).setUint32(1, value.length);
  payload.set(value, 5);
  return payload;
}

for (const authMethod of ['password', 'publickey']) {
  for (const mode of [undefined, 'forward']) {
    test(`async ${authMethod} rejection stops retries in ${mode ?? 'terminal'} mode`, async () => {
      const f = fixture(authMethod, mode);
      f.push(await SSHPacketBuilder.build(authFailure('publickey,password'), 8, null, 0));
      await f.session.readLoop();
      assert.deepEqual(f.closes, [4001]);
      assert.equal(f.messages.at(-1).retryable, false);
      assert.equal(f.messages.at(-1).message, 'SSH authentication failed');
      assert.equal(f.tcpClosed(), true);
      assert.equal(f.config.password, undefined);
      assert.equal(f.config.privateKey, undefined);
    });
  }
}

test('password authentication still falls back to keyboard-interactive before stopping', async () => {
  const f = fixture();
  const sent: Uint8Array[] = [];
  f.session.sendEncrypted = async (payload: Uint8Array) => { sent.push(payload); };
  await f.session.handleAuth(51, authFailure('keyboard-interactive'));
  assert.equal(f.session.passwordAuthMethod, 'keyboard-interactive');
  assert.equal(sent.length, 1);
  assert.equal(f.config.password, 'test-only');
  await assert.rejects(f.session.handleAuth(51, authFailure('keyboard-interactive')), SSHAuthDefectError);
});

test('host trust failures stop retries but transport failures keep their existing policy', () => {
  for (const message of ['Host key was not accepted', 'SSH host key signature verification failed']) {
    const f = fixture();
    f.session.fail(new SSHAuthDefectError(message), 'read_error');
    assert.equal(f.messages[0].retryable, false);
    assert.deepEqual(f.closes, [4001]);
  }
  const f = fixture();
  f.session.fail(new Error('Transport interrupted'), 'read_error');
  assert.equal(f.messages[0].retryable, undefined);
  assert.deepEqual(f.closes, [1011]);
});

test('invalid hybrid reply disconnects with KEY_EXCHANGE_FAILED without downgrade or retry', async () => {
  const f = fixture();
  f.session.phase = 'kex';
  f.session.kexName = 'mlkem768x25519-sha256';
  f.session.localKex = new Uint8Array([20]);
  f.session.remoteKex = new Uint8Array([20]);
  f.session.clientPublic = new Uint8Array(1216);
  f.session.hybridPair = { kemPrivateKey: {}, x25519PrivateKey: {} };
  const sent: Uint8Array[] = [];
  f.session.sendPlain = async (payload: Uint8Array) => { sent.push(payload); };
  f.push(await SSHPacketBuilder.build(new Uint8Array([31]), 8, null, 0));
  await f.session.readLoop();
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 1); // SSH_MSG_DISCONNECT; no replacement KEXINIT.
  assert.equal(new DataView(sent[0].buffer, sent[0].byteOffset).getUint32(1), 3);
  assert.equal(f.session.kexName, 'mlkem768x25519-sha256');
  assert.equal(f.session.hybridPair, null);
  assert.equal(f.session.clientPublic, null);
  assert.deepEqual(f.closes, [4001]);
  assert.equal(f.messages.at(-1).retryable, false);
  assert.equal(f.tcpClosed(), true);
});

test('closing a connection releases all ephemeral key references', () => {
  const f = fixture();
  f.session.hybridPair = { kemPrivateKey: {}, x25519PrivateKey: {} };
  f.session.curvePair = {};
  f.session.ecdhPair = {};
  f.session.clientPublic = new Uint8Array(1216);
  f.session.fail(new SSHKeyExchangeError('Invalid hybrid exchange'), 'read_error');
  for (const key of ['hybridPair', 'curvePair', 'ecdhPair', 'clientPublic']) assert.equal(f.session[key], null);
  assert.equal(f.messages.at(-1).retryable, false);
});

async function negotiateTransport(c2s: string, s2c: string, outgoing: string, incoming: string) {
  const { session } = fixture();
  session.phase = 'kex';
  session.localKex = KEXInitBuilder.build();
  session.sendEcdhInit = async () => {};
  const lists = ['curve25519-sha256', 'ssh-ed25519', c2s, s2c, outgoing, incoming, 'none', 'none', '', ''];
  const payload = concat(session.localKex.slice(0, 17), ...lists.map(value => encodeString(value)), new Uint8Array(5));
  await session.handlePacket({ payload });
  return [session.macC2S, session.macS2C];
}

test('AEAD ignores disjoint MAC lists only in the corresponding direction', async () => {
  const gcm = 'aes256-gcm@openssh.com';
  const ctr = 'aes128-ctr';
  const unsupported = 'hmac-sha1';
  const mac = 'hmac-sha2-256';
  assert.deepEqual(await negotiateTransport(gcm, gcm, unsupported, unsupported), ['none', 'none']);
  assert.deepEqual(await negotiateTransport(gcm, ctr, unsupported, mac), ['none', mac]);
  assert.deepEqual(await negotiateTransport(ctr, gcm, mac, unsupported), [mac, 'none']);
  await assert.rejects(negotiateTransport(ctr, gcm, unsupported, mac), /No common client MAC/);
  await assert.rejects(negotiateTransport(gcm, ctr, mac, unsupported), /No common server MAC/);
});

test('CTR prefers EtM and negotiates each SHA-2 variant independently', async () => {
  const ctr = 'aes256-ctr';
  const sha256 = 'hmac-sha2-256-etm@openssh.com';
  const sha512 = 'hmac-sha2-512-etm@openssh.com';
  assert.deepEqual(await negotiateTransport(ctr, ctr, 'hmac-sha2-256,' + sha512, sha256), [sha512, sha256]);
});

test('a second KEXINIT cannot replace a negotiated hybrid exchange', async () => {
  const { session } = fixture();
  session.phase = 'kex';
  session.localKex = KEXInitBuilder.build(true);
  session.sendEcdhInit = async () => {};
  await session.handlePacket({ payload: KEXInitBuilder.build(true) });
  await assert.rejects(session.handlePacket({ payload: KEXInitBuilder.build(false) }), SSHKeyExchangeError);
  assert.equal(session.kexName, 'mlkem768x25519-sha256');
});

test('hybrid initialization failure stops retries before any credentials are sent', async () => {
  const f = fixture();
  f.session.phase = 'kex';
  f.session.localKex = KEXInitBuilder.build(true);
  f.session.sendEcdhInit = async () => { throw new Error('Key generation failed'); };
  const sent: number[] = [];
  f.session.sendPlain = async (payload: Uint8Array) => { sent.push(payload[0]); };
  f.push(await SSHPacketBuilder.build(KEXInitBuilder.build(true), 8, null, 0));
  await f.session.readLoop();
  assert.deepEqual(sent, [1]);
  assert.deepEqual(f.closes, [4001]);
  assert.equal(f.messages.at(-1).retryable, false);
});
