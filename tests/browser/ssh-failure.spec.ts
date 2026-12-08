import { test, expect } from '@playwright/test';
import type { WebSocketRoute } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

test('SSH session log shows only the selected KEX between version exchange and host verification', async ({ page }) => {
  await fileFixture(page);
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket('**/api/ssh?*', (ws) => {
    sockets.push(ws);
    ws.onMessage((raw) => {
      if (typeof raw !== 'string' || JSON.parse(raw).type !== 'connect') return;
      const kex = sockets.length === 1 ? 'mlkem768x25519-sha256' : 'curve25519-sha256';
      ws.send(JSON.stringify({ type: 'status', event: 'version_ready' }));
      ws.send(JSON.stringify({ type: 'status', event: 'kex_negotiated', message: kex }));
      ws.send(JSON.stringify({ type: 'status', event: 'host_key_verified', message: 'Host key verified (ssh-ed25519)' }));
      ws.send(JSON.stringify({ type: 'ready', negotiated: { kex, cipherC2S: 'aes128-gcm@openssh.com' } }));
      ws.send(JSON.stringify({ type: 'status', event: 'shell_ready' }));
    });
  });

  await connectFiles(page);
  const rows = page.locator('#event-log .event-line', { hasText: '密钥交换算法（KEX）' });
  await expect(rows).toHaveCount(1);
  await expect(rows.last().locator('span')).toHaveText('密钥交换算法（KEX）：mlkem768x25519-sha256');
  await expect(rows.last().locator('xpath=preceding-sibling::*[1]')).toContainText('版本交换完成，正在协商密钥');
  await expect(rows.last().locator('xpath=following-sibling::*[1]')).toContainText('Host key verified');
  await expect(page.locator('#event-log')).not.toContainText('aes128-gcm@openssh.com');
  await expect(page.locator('#event-log')).not.toContainText('连接详情');

  sockets[0].close({ code: 1011, reason: 'Transport interrupted' });
  await expect(rows).toHaveCount(2);
  await expect(rows.last().locator('span')).toHaveText('密钥交换算法（KEX）：curve25519-sha256');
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
