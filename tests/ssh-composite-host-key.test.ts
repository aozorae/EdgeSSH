import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { COMPOSITE_HOST_KEY, supportsCompositeHostKey, verifyCompositeHostSignature } from '../src/ssh/host-key-composite.ts';
import { KEXInitBuilder, filterExtInfo, negotiate, parseKEXInit } from '../src/ssh/kex.ts';
import { classifyHostKey } from '../src/ssh/host-key.ts';
import { concat, encodeString } from '../src/ssh/utils.ts';

test('composite host key negotiation is independent of KEX and preserves existing host key preference', () => {
  for (const hybrid of [false, true]) {
    const legacy = parseKEXInit(KEXInitBuilder.build(hybrid, false));
    const capable = parseKEXInit(KEXInitBuilder.build(hybrid, true));
    assert.deepEqual(filterExtInfo(capable.kexAlgorithms), filterExtInfo(legacy.kexAlgorithms));
    assert.deepEqual(capable.hostKeyAlgorithms, [...legacy.hostKeyAlgorithms, COMPOSITE_HOST_KEY]);
    assert.equal(negotiate(capable.hostKeyAlgorithms, [COMPOSITE_HOST_KEY, 'ssh-ed25519'], 'host key'), 'ssh-ed25519');
    assert.equal(negotiate(capable.hostKeyAlgorithms, [COMPOSITE_HOST_KEY], 'host key'), COMPOSITE_HOST_KEY);
    assert.equal(negotiate(capable.hostKeyAlgorithms, ['ssh-ed25519'], 'host key'), 'ssh-ed25519');
    assert.equal(negotiate(capable.hostKeyAlgorithms, ['ssh-ed25519', `${COMPOSITE_HOST_KEY}@openssh.com`], 'host key'), 'ssh-ed25519');
  }
  assert.equal(classifyHostKey('SHA256:old', 'SHA256:composite'), 'changed');
});

test('validates both signatures and rejects independently corrupted components and incorrect context', { skip: !supportsCompositeHostKey() }, async () => {
  const subtle = crypto.subtle as unknown as {
    generateKey(algorithm: string, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
    exportKey(format: string, key: CryptoKey): Promise<ArrayBuffer>;
    sign(algorithm: string | { name: string; context: Buffer }, key: CryptoKey, message: Buffer): Promise<ArrayBuffer>;
  };
  const ml = await subtle.generateKey('ML-DSA-44', true, ['sign', 'verify']);
  const ed = await subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const type = encodeString(COMPOSITE_HOST_KEY);
  const host = concat(type, encodeString(concat(
    new Uint8Array(await subtle.exportKey('raw-public', ml.publicKey)),
    new Uint8Array(await subtle.exportKey('raw', ed.publicKey)),
  )));
  const hash = Uint8Array.from({ length: 32 }, (_, i) => i);
  const context = Buffer.from('COMPSIG-MLDSA44-Ed25519-SHA512');
  const message = Buffer.concat([
    Buffer.from('CompositeAlgorithmSignatures2025'), context, Buffer.of(0),
    createHash('sha512').update(hash).digest(),
  ]);
  const mlSig = new Uint8Array(await subtle.sign({ name: 'ML-DSA-44', context }, ml.privateKey, message));
  const edSig = new Uint8Array(await subtle.sign('Ed25519', ed.privateKey, message));
  const signature = concat(mlSig, edSig);
  assert.equal(await verifyCompositeHostSignature(host, type.length, signature, hash), true);
  for (const index of [0, mlSig.length]) {
    const corrupted = signature.slice();
    corrupted[index] ^= 1;
    assert.equal(await verifyCompositeHostSignature(host, type.length, corrupted, hash), false);
  }
  const wrongContext = new Uint8Array(await subtle.sign('ML-DSA-44', ml.privateKey, message));
  assert.equal(await verifyCompositeHostSignature(host, type.length, concat(wrongContext, edSig), hash), false);
  assert.equal(await verifyCompositeHostSignature(host, type.length, signature, new Uint8Array(32)), false);
});

test('rejects wrong lengths and trailing bytes before importing public keys', async () => {
  const type = encodeString(COMPOSITE_HOST_KEY);
  const host = concat(type, encodeString(new Uint8Array(1344)));
  const sig = new Uint8Array(2484);
  await assert.rejects(verifyCompositeHostSignature(host, type.length, sig.subarray(1), new Uint8Array(32)), /Malformed composite/);
  await assert.rejects(verifyCompositeHostSignature(concat(host, Uint8Array.of(0)), type.length, sig, new Uint8Array(32)), /Malformed composite/);
  host[type.length + 3] ^= 1;
  await assert.rejects(verifyCompositeHostSignature(host, type.length, sig, new Uint8Array(32)), /Malformed composite/);
});
