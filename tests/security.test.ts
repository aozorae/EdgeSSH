import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPrivateAddress, isPublicIpLiteral } from '../src/backend/security.ts';

test('private IPv4 hidden inside IPv6 translation forms is refused', () => {
  for (const host of [
    '::127.0.0.1', '::10.0.0.1', '::ffff:127.0.0.1', '::ffff:0:127.0.0.1',
    '64:ff9b::169.254.169.254', '64:ff9b:1::10.0.0.1',
    '2002:7f00:1::', '2002:a00:1::', '2001:0:7f00:1::f5ff:fffe',
  ]) {
    assert.equal(isPrivateAddress(host), true, host);
    assert.equal(isPublicIpLiteral(host), false, host);
  }
});

test('special-use IPv6 ranges are refused', () => {
  for (const host of [
    '::', '::1', 'fd00::1', 'fe80::1', 'fec0::1', 'ff02::1',
    '100::1', '2001:db8::1', '3fff::1', '2001:2::1', '2001:20::1', '5f00::1',
  ]) {
    assert.equal(isPrivateAddress(host), true, host);
    assert.equal(isPublicIpLiteral(host), false, host);
  }
});

test('public addresses and public embedded forms stay allowed', () => {
  for (const host of [
    '8.8.8.8', '2001:4860:4860::8888', '2606:4700:4700::1111',
    '2002:808:808::', '64:ff9b::8.8.8.8', '::ffff:8.8.8.8',
  ]) {
    assert.equal(isPrivateAddress(host), false, host);
  }
  assert.equal(isPublicIpLiteral('2001:4860:4860::8888'), true);
  assert.equal(isPublicIpLiteral('2002:808:808::'), true);
});
