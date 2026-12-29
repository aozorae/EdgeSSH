import { concat, readUint32, toBufferSource } from './utils.ts';

export const COMPOSITE_HOST_KEY = 'ssh-mldsa44-ed25519';
const ML_DSA = 'ML-DSA-44';
const ML_DSA_KEY_BYTES = 1312;
const ML_DSA_SIGNATURE_BYTES = 2420;
const encoder = new TextEncoder();
const label = encoder.encode('COMPSIG-MLDSA44-Ed25519-SHA512');
const prefix = encoder.encode('CompositeAlgorithmSignatures2025');

export function supportsCompositeHostKey(): boolean {
  const subtle = globalThis.SubtleCrypto as (typeof SubtleCrypto & {
    supports?: (operation: string, algorithm: string) => boolean;
  }) | undefined;
  return typeof subtle?.supports === 'function' && subtle.supports('verify', ML_DSA)
    && subtle.supports('importKey', ML_DSA) && subtle.supports('verify', 'Ed25519');
}

export async function verifyCompositeHostSignature(
  hostKey: Uint8Array, offset: number, signature: Uint8Array, exchangeHash: Uint8Array,
): Promise<boolean> {
  const keyBytes = ML_DSA_KEY_BYTES + 32;
  if (hostKey.length - offset !== 4 + keyBytes || readUint32(hostKey, offset) !== keyBytes
    || signature.length !== ML_DSA_SIGNATURE_BYTES + 64) {
    throw new Error('Malformed composite SSH host key or signature');
  }
  const key = hostKey.subarray(offset + 4);
  const message = await compositeMessage(exchangeHash);
  const subtle = crypto.subtle;
  const importPublic = subtle.importKey as unknown as (
    format: 'raw-public', data: BufferSource, algorithm: string, extractable: boolean, usages: KeyUsage[],
  ) => Promise<CryptoKey>;
  const mlKey = await importPublic.call(subtle, 'raw-public', toBufferSource(key.subarray(0, ML_DSA_KEY_BYTES)), ML_DSA, false, ['verify']);
  const edKey = await subtle.importKey('raw', toBufferSource(key.subarray(ML_DSA_KEY_BYTES)), 'Ed25519', false, ['verify']);
  const mlAlgorithm = { name: ML_DSA, context: toBufferSource(label) };
  const [mlValid, edValid] = await Promise.all([
    subtle.verify(mlAlgorithm, mlKey, toBufferSource(signature.subarray(0, ML_DSA_SIGNATURE_BYTES)), message),
    subtle.verify('Ed25519', edKey, toBufferSource(signature.subarray(ML_DSA_SIGNATURE_BYTES)), message),
  ]);
  return mlValid && edValid;
}

async function compositeMessage(data: Uint8Array) {
  // OpenSSH 10.6 composite signing uses an empty application context and
  // the composite label as the ML-DSA context.
  const digest = await crypto.subtle.digest('SHA-512', toBufferSource(data));
  return toBufferSource(concat(prefix, label, Uint8Array.of(0), new Uint8Array(digest)));
}

export async function importCompositeSeeds(secret: Uint8Array, edPkcs8: Uint8Array) {
  const subtle = crypto.subtle as unknown as {
    importKey(format: 'raw-seed', seed: BufferSource, algorithm: string, extractable: boolean, usage: ['sign']): Promise<CryptoKey>;
  };
  const mlKey = await subtle.importKey('raw-seed', toBufferSource(secret), ML_DSA, false, ['sign']);
  const signingKey = await crypto.subtle.importKey('pkcs8', toBufferSource(edPkcs8), 'Ed25519', false, ['sign']);
  return { mlKey, signingKey };
}

export async function signComposite(mlKey: CryptoKey, signingKey: CryptoKey, data: Uint8Array) {
  const message = await compositeMessage(data);
  const params = { name: ML_DSA, context: toBufferSource(label) };
  const [ml, ed] = await Promise.all([
    crypto.subtle.sign(params, mlKey, message),
    crypto.subtle.sign('Ed25519', signingKey, message),
  ]);
  return concat(new Uint8Array(ml), new Uint8Array(ed));
}
