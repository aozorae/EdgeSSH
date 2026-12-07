import { test, expect } from '@playwright/test';
import type { WebSocketRoute } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

test('SSH session log shows the negotiated algorithms for each connection', async ({ page }) => {
  await fileFixture(page);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      if (typeof raw !== 'string' || JSON.parse(raw).type !== 'connect') return;
      ws.send(JSON.stringify({
        type: 'ready',
        negotiated: {
          kex: sockets.length === 1 ? 'curve25519-sha256' : 'ecdh-sha2-nistp256',
          hostKeyAlgorithm: 'ssh-ed25519',
          cipherC2S: 'aes128-gcm@openssh.com',
          cipherS2C: 'aes256-ctr',
          macC2S: 'none',
          macS2C: 'hmac-sha2-256',
          compression: 'none',
          authMethod: 'keyboard-interactive',
        },
      }));
      ws.send(JSON.stringify({ type: 'status', event: 'shell_ready' }));
    });
  });

  await connectFiles(page);
  const rows = page.locator('#event-log [data-category="ssh-details"]');
  await expect(rows).toHaveCount(1);
  await expect(rows.last()).toContainText('密钥交换（KEX） curve25519-sha256');
  await expect(rows.last()).toContainText('主机签名 ssh-ed25519');
  await expect(rows.last()).toContainText('客户端→服务器 aes128-gcm@openssh.com / 服务器→客户端 aes256-ctr');
  await expect(rows.last()).toContainText('客户端→服务器 随加密验证（AEAD） / 服务器→客户端 hmac-sha2-256');
  await expect(rows.last()).toContainText('压缩 none · 认证 keyboard-interactive');

  sockets[0].close({ code: 1011, reason: 'Transport interrupted' });
  await expect(rows).toHaveCount(2);
  await expect(rows.last()).toContainText('密钥交换（KEX） ecdh-sha2-nistp256');
});

for (const signal of ['error-message', 'close-code', 'reconnect-close-code']) {
  test(`SSH deterministic failure stops automatic reconnect: ${signal}`, async ({ page }) => {
    await fileFixture(page);
    const sockets: WebSocketRoute[] = [];
    await page.routeWebSocket('**/api/ssh?*', (ws) => {
      sockets.push(ws);
      ws.onMessage((raw) => {
        if (typeof raw !== 'string' || JSON.parse(raw).type !== 'connect') return;
        ws.send(JSON.stringify({ type: 'ready' }));
      });
    });
    await connectFiles(page);
    await expect(page.locator('#files-connection-state')).toHaveText('SSH 已连接');
    if (signal === 'reconnect-close-code') {
      sockets[0].close({ code: 1011, reason: 'Transport interrupted' });
      await expect.poll(() => sockets.length).toBe(2);
      await expect(page.locator('#files-connection-state')).toHaveText('SSH 已连接');
    }
    const active = sockets.at(-1)!;
    if (signal === 'error-message') {
      active.send(JSON.stringify({ type: 'error', message: 'SSH authentication failed', retryable: false }));
    } else {
      active.close({ code: 4001, reason: 'SSH session failed' });
    }
    await expect(page.locator('#files-connect')).toBeEnabled();
    await expect(page.locator('#files-connection-state')).not.toHaveText('SSH 已连接');
    const count = sockets.length;
    // 首次自动重连延迟为 1 秒，跨过该期限核验不再使用失败凭据。
    await page.waitForTimeout(1400);
    expect(sockets.length).toBe(count);
    await page.locator('#files-connect').click();
    await expect.poll(() => sockets.length).toBe(count + 1);
    await expect(page.locator('#files-connection-state')).toHaveText('SSH 已连接');
  });
}
