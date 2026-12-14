import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { getMacSpec } from '../src/ssh/algorithms.ts';
import { SSHAESCTRCipher, SSHHMAC } from '../src/ssh/crypto.ts';
import { SSHPacketBuilder, SSHPacketParser } from '../src/ssh/packet.ts';
import { concat, encodeUint32, readUint32 } from '../src/ssh/utils.ts';

for (const bits of [256, 512]) {
  const algorithm = 'hmac-sha2-' + bits + '-etm@openssh.com';
  test(algorithm + ' authenticates clear length and ciphertext across fragmented packets', async () => {
    const spec = getMacSpec(algorithm);
    const key = new Uint8Array(spec.keyLength).fill(7);
    const mac = new SSHHMAC(algorithm, key);
    const sender = new SSHAESCTRCipher(new Uint8Array(16), new Uint8Array(16));
    const receiver = new SSHAESCTRCipher(new Uint8Array(16), new Uint8Array(16));
    await Promise.all([mac.init(), sender.init(), receiver.init()]);
    const payloads = [new Uint8Array(11).fill(3), new Uint8Array(32_768).fill(5)];
    const frames: Uint8Array[] = [];
    for (const [seq, payload] of payloads.entries()) {
      const frame = await SSHPacketBuilder.build(payload, 16, sender.encrypt.bind(sender), seq, 'etm', mac.sign.bind(mac));
      const length = readUint32(frame, 0);
      assert.equal(length % 16, 0);
      assert.equal(frame.length, 4 + length + bits / 8);
      const expected = createHmac('sha' + bits, key).update(encodeUint32(seq)).update(frame.subarray(0, 4 + length)).digest();
      assert.deepEqual(frame.subarray(4 + length), Uint8Array.from(expected));
      frames.push(frame);
    }

    const parser = new SSHPacketParser();
    const verify = (data: Uint8Array, tag: Uint8Array, seq: number) => mac.verify(data, seq, tag);
    const next = () => parser.nextPacket(16, receiver.decrypt.bind(receiver), 'etm', spec.length, verify);
    parser.feed(frames[0].subarray(0, 3));
    assert.equal(await next(), null);
    parser.feed(frames[0].subarray(3, -1));
    assert.equal(await next(), null);
    parser.feed(concat(frames[0].slice(-1), frames[1]));
    for (const payload of payloads) assert.deepEqual((await next())?.payload, payload);

    for (const offset of [4, frames[0].length - 1]) {
      const corrupted = frames[0].slice();
      corrupted[offset] ^= 1;
      const invalid = new SSHPacketParser();
      invalid.feed(corrupted);
      await assert.rejects(invalid.nextPacket(16, () => assert.fail('decrypted before verification'),
        'etm', spec.length, verify), /Invalid packet MAC/);
    }
  });
}
