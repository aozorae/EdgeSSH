import { SSH_MSG_KEX_ECDH_INIT } from '../types.ts';
import { Curve25519KeyExchange } from './kex-curve25519.ts';
import { ECDHKeyExchange } from './kex-ecdh.ts';
import { concat, encodeString, toBufferSource } from './utils.ts';

const ML_KEM = 'ML-KEM-768';
const KEM_PUBLIC_KEY_LENGTH = 1184;
const KEM_CIPHERTEXT_LENGTH = 1088;
const SECRET_LENGTH = 32;
const X25519_PUBLIC_KEY_LENGTH = 32;

// Workers exposes these methods with webcrypto_modern_algorithms enabled.
interface KemSubtleCrypto {
  constructor: { supports?: (operation: string, algorithm: string) => boolean };
  generateKey(algorithm: typeof ML_KEM, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
  exportKey(format: 'raw-public', key: CryptoKey): Promise<ArrayBuffer>;
  decapsulateBits(algorithm: typeof ML_KEM, key: CryptoKey, ciphertext: BufferSource): Promise<ArrayBuffer>;
}

export function supportsMlKem768(subtle: object = crypto.subtle): boolean {
  const native = subtle as Partial<KemSubtleCrypto>;
  const ctor = native.constructor;
  return typeof native.decapsulateBits === 'function'
    && typeof ctor?.supports === 'function'
    && ctor.supports('generateKey', ML_KEM)
    && ctor.supports('exportKey', ML_KEM)
    && ctor.supports('decapsulateBits', ML_KEM);
}

export interface MlKem768X25519KeyPair {
  kemPrivateKey: CryptoKey;
  x25519PrivateKey: CryptoKey;
  publicKey: Uint8Array;
}

export async function encodeMlKem768X25519Secret(kemSecret: Uint8Array, x25519Secret: Uint8Array): Promise<Uint8Array> {
  if (kemSecret.length !== SECRET_LENGTH || x25519Secret.length !== SECRET_LENGTH) {
    throw new Error('Invalid hybrid key exchange secret length');
  }
  // RFC 10042: SSH string, not mpint. Use this same encoding for H and the KDF.
  const combined = new Uint8Array(2 * SECRET_LENGTH);
  combined.set(kemSecret);
  combined.set(x25519Secret, SECRET_LENGTH);
  try {
    return encodeString(new Uint8Array(await crypto.subtle.digest('SHA-256', combined)));
  } finally { combined.fill(0); }
}

export class MlKem768X25519KeyExchange {
  static async generateKeyPair(): Promise<MlKem768X25519KeyPair> {
    const subtle = crypto.subtle as unknown as KemSubtleCrypto;
    const kem = await subtle.generateKey(ML_KEM, false, ['decapsulateBits']);
    const kemPublicKey = new Uint8Array(await subtle.exportKey('raw-public', kem.publicKey));
    const x25519 = await Curve25519KeyExchange.generateKeyPair();
    const x25519PublicKey = await Curve25519KeyExchange.exportRawPublicKey(x25519);
    if (kemPublicKey.length !== KEM_PUBLIC_KEY_LENGTH || x25519PublicKey.length !== X25519_PUBLIC_KEY_LENGTH) {
      throw new Error('Invalid hybrid key exchange public key length');
    }
    return {
      kemPrivateKey: kem.privateKey,
      x25519PrivateKey: x25519.privateKey,
      publicKey: concat(kemPublicKey, x25519PublicKey),
    };
  }

  static buildInit(clientPublicKey: Uint8Array): Uint8Array {
    if (clientPublicKey.length !== KEM_PUBLIC_KEY_LENGTH + X25519_PUBLIC_KEY_LENGTH) {
      throw new Error('Invalid hybrid key exchange client key length');
    }
    return concat(new Uint8Array([SSH_MSG_KEX_ECDH_INIT]), encodeString(clientPublicKey));
  }

  static parseReply(payload: Uint8Array): {
    hostKey: Uint8Array;
    serverRawPublicKey: Uint8Array;
    signature: Uint8Array;
  } {
    const reply = ECDHKeyExchange.parseReply(payload);
    if (reply.serverRawPublicKey.length !== KEM_CIPHERTEXT_LENGTH + X25519_PUBLIC_KEY_LENGTH) {
      throw new Error('Invalid hybrid key exchange server reply length');
    }
    return reply;
  }

  static async computeSharedSecret(pair: MlKem768X25519KeyPair, serverReply: Uint8Array): Promise<Uint8Array> {
    if (serverReply.length !== KEM_CIPHERTEXT_LENGTH + X25519_PUBLIC_KEY_LENGTH) {
      throw new Error('Invalid hybrid key exchange server reply length');
    }
    const subtle = crypto.subtle as unknown as KemSubtleCrypto;
    let kemSecret: Uint8Array | undefined;
    let x25519Secret: Uint8Array | undefined;
    try {
      kemSecret = new Uint8Array(await subtle.decapsulateBits(
        ML_KEM, pair.kemPrivateKey, toBufferSource(serverReply.subarray(0, KEM_CIPHERTEXT_LENGTH)),
      ));
      x25519Secret = await Curve25519KeyExchange.computeRawSharedSecret(
        pair.x25519PrivateKey, serverReply.subarray(KEM_CIPHERTEXT_LENGTH),
      );
      return await encodeMlKem768X25519Secret(kemSecret, x25519Secret);
    } finally {
      kemSecret?.fill(0);
      x25519Secret?.fill(0);
    }
  }
}
