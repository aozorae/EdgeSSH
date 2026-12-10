import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Curve25519KeyExchange } from '../src/ssh/kex-curve25519.ts';
import { KEXInitBuilder, filterExtInfo, negotiate, parseKEXInit } from '../src/ssh/kex.ts';
import { encodeMlKem768X25519Secret, MlKem768X25519KeyExchange, supportsMlKem768 } from '../src/ssh/kex-mlkem768x25519.ts';
import { KeyDerivation } from '../src/ssh/keys.ts';
import { concat, encodeString, readUint32 } from '../src/ssh/utils.ts';

test('a malformed negotiated hybrid reply disconnects without restarting or sending credentials', {
  skip: !supportsMlKem768(),
}, async () => {
  const bundle = await build({ stdin: { contents: `
    export { SSHSession } from './src/backend/session.ts';
    export { SSHPacketBuilder } from './src/ssh/packet.ts';
  `, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'neutral' });
  const { SSHSession, SSHPacketBuilder } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
  const payloads: Uint8Array[] = [];
  const serverKex = await SSHPacketBuilder.build(KEXInitBuilder.build(true), 8, null, 0);
  const malformedReply = concat(Uint8Array.of(31), encodeString('fake-host-key'), encodeString('short'), encodeString('fake-signature'));
  const serverReply = await SSHPacketBuilder.build(malformedReply, 8, null, 1);
  let finish!: () => void;
  const closed = new Promise<void>((resolve) => { finish = resolve; });
  const session = new SSHSession({ readyState: 1, send() {}, close: finish }, {
    readable: new ReadableStream({ start(controller) {
      controller.enqueue(concat(new TextEncoder().encode('SSH-2.0-test\r\n'), serverKex, serverReply));
      controller.close();
    } }),
    writable: new WritableStream({ write(packet: Uint8Array) {
      if (packet[0] !== 0x53) payloads.push(packet.slice(5, packet.length - packet[4]));
    } }),
    close: async () => {},
  }, { timeoutMs: 1000, username: 'test', password: 'never-send-this' });
  await session.start();
  await closed;
  assert.deepEqual(payloads.map((p) => p[0]), [20, 30, 1]);
  assert.equal(readUint32(payloads[1], 1), 1216);
  assert.equal(readUint32(payloads[2], 1), 3);
});

const hybrid = 'mlkem768x25519-sha256';
const curve = 'curve25519-sha256';
const nist = 'ecdh-sha2-nistp256';

test('native ML-KEM and X25519 produce the same SSH secret on both sides', {
  skip: !supportsMlKem768(),
}, async () => {
  const subtle = crypto.subtle as unknown as {
    importKey(format: string, bytes: Uint8Array, algorithm: string, extractable: boolean, usages: string[]): Promise<CryptoKey>;
    encapsulateBits(algorithm: string, key: CryptoKey): Promise<{ ciphertext: ArrayBuffer; sharedKey: ArrayBuffer }>;
  };
  const client = await MlKem768X25519KeyExchange.generateKeyPair();
  assert.equal(client.kemPrivateKey.extractable, false);
  const publicKem = await subtle.importKey('raw-public', client.publicKey.slice(0, 1184), 'ML-KEM-768', false, ['encapsulateBits']);
  const { ciphertext, sharedKey } = await subtle.encapsulateBits('ML-KEM-768', publicKem);
  const serverX = await Curve25519KeyExchange.generateKeyPair();
  const serverPublicX = await Curve25519KeyExchange.exportRawPublicKey(serverX);
  const xSecret = await Curve25519KeyExchange.computeRawSharedSecret(serverX.privateKey, client.publicKey.slice(1184));
  const expected = createHash('sha256').update(new Uint8Array(sharedKey)).update(xSecret).digest();
  const reply = concat(new Uint8Array(ciphertext), serverPublicX);
  const sshSecret = await MlKem768X25519KeyExchange.computeSharedSecret(client, reply);
  assert.deepEqual(Buffer.from(sshSecret), Buffer.concat([Buffer.of(0, 0, 0, 32), expected]));
  const lowOrderReply = concat(new Uint8Array(ciphertext), new Uint8Array(32));
  await assert.rejects(MlKem768X25519KeyExchange.computeSharedSecret(client, lowOrderReply));
});

test('advertises the hybrid KEX first when available and preserves legacy negotiation', () => {
  assert.equal(supportsMlKem768({}), false);
  assert.equal(supportsMlKem768({ decapsulateBits() {} }), false);
  assert.equal(supportsMlKem768({
    constructor: { supports: (_operation: string, algorithm: string) => algorithm === 'ML-KEM-768' },
    decapsulateBits() {},
  }), true);
  const preferred = filterExtInfo(parseKEXInit(KEXInitBuilder.build(true)).kexAlgorithms);
  const legacy = filterExtInfo(parseKEXInit(KEXInitBuilder.build(false)).kexAlgorithms);
  assert.deepEqual(preferred, [hybrid, curve, nist]);
  assert.deepEqual(legacy, [curve, nist]);
  assert.equal(negotiate(preferred, [curve, hybrid], 'KEX'), hybrid);
  assert.equal(negotiate(preferred, [nist], 'KEX'), nist);
  assert.equal(negotiate(legacy, [hybrid, curve], 'KEX'), curve);
});

test('encodes the hybrid secret as an SSH string, including when its high bit is set', async () => {
  const k = await encodeMlKem768X25519Secret(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  assert.equal(Buffer.from(k).toString('hex'), '00000020f818afd37a6dc3bc92fb44731011277006db4efa6e9023cd7468c02335d22a4d');
  const h = new Uint8Array(32).fill(3);
  const keys = await KeyDerivation.deriveKeys(k, h, h);
  const expected = createHash('sha256').update(k).update(h).update('A').update(h).digest().subarray(0, 12);
  assert.deepEqual(Buffer.from(keys.ivClientToServer), expected);
  await assert.rejects(encodeMlKem768X25519Secret(new Uint8Array(31), new Uint8Array(32)), /secret length/);
});

test('uses a single SSH string for the hybrid init and rejects invalid reply sizes before crypto', async () => {
  const clientKey = new Uint8Array(1216).fill(7);
  const init = MlKem768X25519KeyExchange.buildInit(clientKey);
  assert.equal(init[0], 30);
  assert.equal(readUint32(init, 1), clientKey.length);
  assert.deepEqual(init.slice(5), clientKey);
  assert.throws(() => MlKem768X25519KeyExchange.buildInit(new Uint8Array(1215)), /client key length/);
  for (const length of [0, 1119, 1121]) {
    await assert.rejects(MlKem768X25519KeyExchange.computeSharedSecret({} as never, new Uint8Array(length)), /server reply length/);
  }
});
