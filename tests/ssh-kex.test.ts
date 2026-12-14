import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Bundle as the Worker does, including imports whose TypeScript extension is omitted.
const bundle = await build({
  stdin: {
    contents: [
      "export * from './src/ssh/kex-mlkem768x25519.ts';",
      "export * from './src/ssh/kex-curve25519.ts';",
      "export * from './src/ssh/kex.ts';",
    ].join('\n'),
    resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
  },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
});
const { MlKem768X25519KeyExchange: hybrid, supportsMlKem768, Curve25519KeyExchange: curve, KEXInitBuilder, parseKEXInit, filterExtInfo, negotiate } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);
const hybridName = 'mlkem768x25519-sha256';
const legacyNames = ['curve25519-sha256', 'ecdh-sha2-nistp256'];
const nativeSubtle: any = crypto.subtle;
const hasNativeMlkem = supportsMlKem768();

// Independent SSH-string fixture builder, so malformed inputs never depend on the parser.
function sshString(bytes: Uint8Array): Buffer {
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}
function reply(serverBlob = new Uint8Array(1120), hostKey = new Uint8Array([1, 2, 3]), signature = new Uint8Array([4, 5])): Uint8Array {
  return new Uint8Array(Buffer.concat([Buffer.from([31]), sshString(hostKey), sshString(serverBlob), sshString(signature)]));
}
async function withSubtle(subtle: object, run: () => unknown): Promise<unknown> {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { subtle, getRandomValues } });
  try { return await run(); }
  finally { Object.defineProperty(globalThis, 'crypto', descriptor); }
}

test('hybrid is preferred only when the runtime provides all required ML-KEM operations', async () => {
  for (const missing of ['decapsulateBits method', 'supports method', 'generateKey', 'exportKey', 'decapsulateBits']) {
    const subtle = {
      constructor: missing === 'supports method' ? {} : {
        supports(operation: string, algorithm: string) { return algorithm === 'ML-KEM-768' && operation !== missing; },
      },
      ...(missing === 'decapsulateBits method' ? {} : { decapsulateBits() {} }),
    };
    await withSubtle(subtle, () => {
      assert.equal(supportsMlKem768(), false, missing);
      assert.deepEqual(filterExtInfo(parseKEXInit(KEXInitBuilder.build()).kexAlgorithms), legacyNames, missing);
    });
  }
  await withSubtle({ constructor: { supports: () => true }, decapsulateBits() {} }, () => {
    const offered = filterExtInfo(parseKEXInit(KEXInitBuilder.build()).kexAlgorithms);
    assert.deepEqual(offered, [hybridName, ...legacyNames]);
    assert.equal(negotiate(offered, [...legacyNames, hybridName]), hybridName);
    for (const legacy of legacyNames) assert.equal(negotiate(offered, [legacy]), legacy);
    assert.throws(() => negotiate(offered, ['unsupported-kex']), /No common/);
  });
});

test('hybrid INIT sends one SSH string containing the complete 1216-byte client blob', () => {
  const clientBlob = new Uint8Array(1216);
  clientBlob.fill(0x41, 0, 1184); clientBlob.fill(0x62, 1184);
  const packet = hybrid.buildInit(clientBlob);
  assert.equal(packet[0], 30);
  assert.equal(packet.length, 1 + 4 + 1216);
  assert.equal(Buffer.from(packet).readUInt32BE(1), 1216);
  assert.deepEqual(packet.subarray(5), clientBlob);
  for (const length of [0, 32, 1184, 1215, 1217]) {
    assert.throws(() => hybrid.buildInit(new Uint8Array(length)), undefined, `accepted client length ${length}`);
  }
});

test('hybrid REPLY rejects truncated, oversized and noncanonical fields', () => {
  const serverBlob = new Uint8Array(1120);
  serverBlob.fill(0x43, 0, 1088); serverBlob.fill(0x64, 1088);
  const packet = reply(serverBlob);
  const parsed = hybrid.parseReply(packet);
  assert.deepEqual(parsed.hostKey, new Uint8Array([1, 2, 3]));
  assert.deepEqual(parsed.serverRawPublicKey, serverBlob);
  assert.deepEqual(parsed.signature, new Uint8Array([4, 5]));

  const wrongType = packet.slice(); wrongType[0] = 30;
  const hugeHostLength = packet.slice(); hugeHostLength.fill(255, 1, 5);
  const hugeServerLength = packet.slice(); hugeServerLength.fill(255, 8, 12);
  const malformed = [
    wrongType, hugeHostLength, hugeServerLength,
    packet.subarray(0, 4), packet.subarray(0, 9), packet.subarray(0, packet.length - 1),
    new Uint8Array([...packet, 0]),
    reply(serverBlob, new Uint8Array()), reply(serverBlob, undefined, new Uint8Array()),
    ...[0, 32, 1088, 1119, 1121].map(length => reply(new Uint8Array(length))),
  ];
  for (const [index, invalid] of malformed.entries()) {
    assert.throws(() => hybrid.parseReply(invalid), undefined, `accepted malformed reply ${index}`);
  }
});

test('server blob length is validated before either cryptographic operation', async t => {
  let decapsulations = 0, derivations = 0;
  t.mock.method(curve, 'computeRawSharedSecret', async () => { derivations++; return new Uint8Array(32); });
  await withSubtle({ decapsulateBits() { decapsulations++; return new ArrayBuffer(32); } }, async () => {
    for (const length of [0, 32, 1088, 1119, 1121]) {
      await assert.rejects(hybrid.computeSharedSecret({}, new Uint8Array(length)));
    }
  });
  assert.equal(decapsulations, 0);
  assert.equal(derivations, 0);
});

test('hybrid hashes PQ then raw X25519 and preserves leading-zero/high-bit K as a string', async t => {
  const classical = Uint8Array.from({ length: 32 }, (_, index) => 255 - index);
  t.mock.method(curve, 'computeRawSharedSecret', async () => classical.slice());
  const serverBlob = new Uint8Array(1120);
  const pair = { kemPrivateKey: {}, x25519PrivateKey: {} };
  // The fixed inputs intentionally exercise the two cases where SSH mpint differs.
  for (const counter of [0, 334]) {
    const pq = Buffer.alloc(32); pq.writeUInt32BE(counter);
    const expectedHash = createHash('sha256').update(pq).update(classical).digest();
    assert.equal(counter === 0 ? expectedHash[0] >= 0x80 : expectedHash[0] === 0, true);
    await withSubtle({
      digest: nativeSubtle.digest.bind(nativeSubtle),
      async decapsulateBits(algorithm: string, key: unknown, ciphertext: Uint8Array) {
        assert.equal(algorithm, 'ML-KEM-768');
        assert.equal(key, pair.kemPrivateKey);
        assert.equal(ciphertext.byteLength, 1088);
        return Uint8Array.from(pq).buffer;
      },
    }, async () => {
      const encoded = await hybrid.computeSharedSecret(pair, serverBlob);
      assert.equal(encoded.length, 36);
      assert.deepEqual(Buffer.from(encoded), sshString(expectedHash));
    });
  }
});

test('raw X25519 extraction keeps the legacy mpint encoding and rejects all-zero secrets', async () => {
  for (const raw of [new Uint8Array(32).fill(0x80), new Uint8Array([0, 1, ...new Uint8Array(30)])]) {
    await withSubtle({
      async importKey() { return {}; },
      async deriveBits() { return raw.slice().buffer; },
    }, async () => {
      assert.deepEqual(await curve.computeRawSharedSecret({}, new Uint8Array(32)), raw);
      const expected = raw[0] === 0x80 ? Buffer.concat([Buffer.from([0]), raw]) : Buffer.from(raw.subarray(1));
      assert.deepEqual(Buffer.from(await curve.computeSharedSecret({}, new Uint8Array(32))), sshString(expected));
    });
  }
  await withSubtle({ async importKey() { return {}; }, async deriveBits() { return new ArrayBuffer(32); } }, async () => {
    await assert.rejects(curve.computeRawSharedSecret({}, new Uint8Array(32)), /all-zero/);
    await assert.rejects(curve.computeSharedSecret({}, new Uint8Array(32)), /all-zero/);
  });
});

test('native ML-KEM/X25519 interoperates with an independently constructed server exchange', {
  skip: !hasNativeMlkem && 'This Node.js runtime has no native ML-KEM; packet and fallback tests still run',
}, async () => {
  const pair = await hybrid.generateKeyPair();
  assert.equal(pair.kemPrivateKey.extractable, false);
  const clientBlob = pair.publicKey;
  assert.equal(clientBlob.length, 1216);

  const clientKemKey = await nativeSubtle.importKey('raw-public', clientBlob.subarray(0, 1184), 'ML-KEM-768', false, ['encapsulateBits']);
  const { ciphertext, sharedKey } = await nativeSubtle.encapsulateBits('ML-KEM-768', clientKemKey);
  const serverPair = await nativeSubtle.generateKey('X25519', false, ['deriveBits']);
  const serverPublic = new Uint8Array(await nativeSubtle.exportKey('raw', serverPair.publicKey));
  const clientCurveKey = await nativeSubtle.importKey('raw', clientBlob.subarray(1184), 'X25519', false, []);
  const classical = await nativeSubtle.deriveBits({ name: 'X25519', public: clientCurveKey }, serverPair.privateKey, 256);
  const serverBlob = new Uint8Array(Buffer.concat([Buffer.from(ciphertext), serverPublic]));
  const serverSecret = createHash('sha256').update(Buffer.from(sharedKey)).update(Buffer.from(classical)).digest();
  assert.deepEqual(Buffer.from(await hybrid.computeSharedSecret(pair, serverBlob)), sshString(serverSecret));

  const zeroCurve = serverBlob.slice(); zeroCurve.fill(0, 1088);
  await assert.rejects(hybrid.computeSharedSecret(pair, zeroCurve));
  // ML-KEM implicit rejection can return a different secret for a corrupted ciphertext.
  // The SSH host signature must authenticate that secret's exchange hash (integration tested).
  const corrupted = serverBlob.slice(); corrupted[0] ^= 1;
  assert.notDeepEqual(Buffer.from(await hybrid.computeSharedSecret(pair, corrupted)), sshString(serverSecret));
});

test('Workers native KEX and composite host signatures work with the deployment flag and are omitted without it', { timeout: 30_000 }, async () => {
  // This test must run even on Node 22, whose own Web Crypto has no ML-KEM.
  // Use the installed Workers runtime and the actual deployment compatibility settings.
  const { Miniflare, convertV4MiniflareOptions } = await import('miniflare');
  const { parse } = await import('smol-toml');
  const template = parse(await readFile(new URL('../wrangler.toml', import.meta.url), 'utf8'));
  const flags = template.compatibility_flags as string[];
  assert.ok(flags.includes('webcrypto_modern_algorithms'));
  const worker = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts',
      contents: `
        import { MlKem768X25519KeyExchange as hybrid, supportsMlKem768 } from './src/ssh/kex-mlkem768x25519.ts';
        import { KEXInitBuilder, parseKEXInit, filterExtInfo } from './src/ssh/kex.ts';
        import { COMPOSITE_HOST_KEY, supportsCompositeHostKey, verifyCompositeHostSignature } from './src/ssh/host-key-composite.ts';
        import { concat, encodeString } from './src/ssh/utils.ts';
        export default {
          async fetch() {
            const supported = supportsMlKem768();
            const compositeSupported = supportsCompositeHostKey();
            const algorithms = filterExtInfo(parseKEXInit(KEXInitBuilder.build()).kexAlgorithms);
            if (!supported) return Response.json({ supported, algorithms, compositeSupported });
            const pair = await hybrid.generateKeyPair();
            const client = pair.publicKey;
            const kemKey = await crypto.subtle.importKey('raw-public', client.slice(0, 1184), 'ML-KEM-768', false, ['encapsulateBits']);
            const { ciphertext, sharedKey } = await crypto.subtle.encapsulateBits('ML-KEM-768', kemKey);
            const serverPair = await crypto.subtle.generateKey('X25519', false, ['deriveBits']);
            const serverPublic = await crypto.subtle.exportKey('raw', serverPair.publicKey);
            const clientPublic = await crypto.subtle.importKey('raw', client.slice(1184), 'X25519', false, []);
            const xSecret = await crypto.subtle.deriveBits({ name: 'X25519', public: clientPublic }, serverPair.privateKey, 256);
            const serverBlob = new Uint8Array(1120);
            serverBlob.set(new Uint8Array(ciphertext));
            serverBlob.set(new Uint8Array(serverPublic), 1088);
            const combined = new Uint8Array(64);
            combined.set(new Uint8Array(sharedKey));
            combined.set(new Uint8Array(xSecret), 32);
            const expected = new Uint8Array(36);
            new DataView(expected.buffer).setUint32(0, 32);
            expected.set(new Uint8Array(await crypto.subtle.digest('SHA-256', combined)), 4);
            const actual = await hybrid.computeSharedSecret(pair, serverBlob);
            const invalidPoint = serverBlob.slice(); invalidPoint.fill(0, 1088);
            let rejectsZeroPoint = false;
            try { await hybrid.computeSharedSecret(pair, invalidPoint); }
            catch { rejectsZeroPoint = true; }
            // Independently sign the OpenSSH composite transcript using the actual
            // Workers primitives; this also runs when the test host uses Node 22.
            const ml = await crypto.subtle.generateKey('ML-DSA-44', false, ['sign', 'verify']);
            const ed = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']);
            const type = encodeString(COMPOSITE_HOST_KEY);
            const host = concat(type, encodeString(concat(
              new Uint8Array(await crypto.subtle.exportKey('raw-public', ml.publicKey)),
              new Uint8Array(await crypto.subtle.exportKey('raw', ed.publicKey)),
            )));
            const exchangeHash = Uint8Array.from({ length: 32 }, (_, index) => index);
            const context = new TextEncoder().encode('COMPSIG-MLDSA44-Ed25519-SHA512');
            const message = concat(
              new TextEncoder().encode('CompositeAlgorithmSignatures2025'), context, Uint8Array.of(0),
              new Uint8Array(await crypto.subtle.digest('SHA-512', exchangeHash)),
            );
            const mlSig = new Uint8Array(await crypto.subtle.sign({ name: 'ML-DSA-44', context }, ml.privateKey, message));
            const edSig = new Uint8Array(await crypto.subtle.sign('Ed25519', ed.privateKey, message));
            const signature = concat(mlSig, edSig);
            const badML = signature.slice(); badML[0] ^= 1;
            const badED = signature.slice(); badED[mlSig.length] ^= 1;
            const wrongContext = new Uint8Array(await crypto.subtle.sign('ML-DSA-44', ml.privateKey, message));
            const verify = sig => verifyCompositeHostSignature(host, type.length, sig, exchangeHash);
            const composite = {
              supported: compositeSupported,
              verified: await verify(signature),
              rejectsML: !await verify(badML), rejectsED: !await verify(badED),
              rejectsContext: !await verify(concat(wrongContext, edSig)),
            };
            return Response.json({
              supported, algorithms, privateExtractable: pair.kemPrivateKey.extractable,
              clientLength: client.length, ciphertextLength: ciphertext.byteLength,
              secretLength: actual.length,
              equal: actual.length === expected.length && actual.every((byte, index) => byte === expected[index]),
              rejectsZeroPoint, composite,
            });
          }
        };`,
    },
    bundle: true, format: 'esm', platform: 'neutral', write: false,
  });
  for (const enabled of [true, false]) {
    const options = {
      modules: true, script: worker.outputFiles[0].text,
      compatibilityDate: String(template.compatibility_date),
      compatibilityFlags: enabled ? flags : flags.filter(flag => flag !== 'webcrypto_modern_algorithms'),
    };
    const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
    try {
      const response = await mf.dispatchFetch('http://localhost/');
      assert.equal(response.status, 200, await response.clone().text());
      const result = await response.json();
      assert.deepEqual(result, enabled ? {
        supported: true, algorithms: [hybridName, ...legacyNames], privateExtractable: false,
        clientLength: 1216, ciphertextLength: 1088, secretLength: 36, equal: true, rejectsZeroPoint: true,
        composite: { supported: true, verified: true, rejectsML: true, rejectsED: true, rejectsContext: true },
      } : { supported: false, algorithms: legacyNames, compositeSupported: false });
    } finally { await mf.dispose(); }
  }
});
