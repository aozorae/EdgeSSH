import { expect, test, type WebSocketRoute } from '@playwright/test';

test('快速连接经跳板首次确认指纹，保存并自动重连时保留路线和目标指纹', async ({ page }) => {
  const hosts = [{ id: 'jump', name: 'Gateway', group: '测试', host: 'gateway.example', port: 22,
    username: 'jump', authMethod: 'password', fingerprint: 'SHA256:' + 'A'.repeat(43), updatedAt: Date.now() }];
  const fingerprint = 'SHA256:' + 'B'.repeat(43);
  const frames: any[] = [];
  const sockets: WebSocketRoute[] = [];
  const saved: any[] = [];
  await page.route('**/api/**', route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Test' }, provider: 'cloudflare' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test', sessionId: crypto.randomUUID() } });
    if (path === '/api/hosts' && request.method() === 'POST') {
      const host = { ...request.postDataJSON(), id: 'target' };
      hosts.push(host);
      saved.push(host);
      return route.fulfill({ json: { host } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts } });
    return route.fulfill({ json: { keys: [], snippets: [], rules: [] } });
  });
  await page.routeWebSocket('**/api/ssh?*', ws => {
    sockets.push(ws);
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw));
      if (frame.type === 'connect') {
        frames.push(frame);
        if (!frame.expectedFingerprint) {
          ws.send(JSON.stringify({ type: 'host_key', fingerprint, keyType: 'ssh-ed25519', trusted: false }));
          return;
        }
      }
      if (frame.type === 'connect' || frame.type === 'host_key_decision') ws.send(JSON.stringify({ type: 'ready' }));
    });
  });
  await page.goto('/');
  await page.locator('#quick-connect').click();
  await page.locator('#host').fill('db.corp.internal');
  await page.locator('#jump-host').selectOption('jump');
  await page.locator('#password').fill('target-password');
  await page.locator('#connect-button').click();
  await expect(page.locator('#host-key-target')).toContainText('Gateway');
  await page.locator('#accept-host-key').click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]).toMatchObject({ jumpHostId: 'jump', fingerprint });
  await expect(page.locator('#profile-id')).toHaveValue('target');
  await sockets[0].close({ code: 1011, reason: 'Test disconnect' });
  await expect.poll(() => frames.length).toBe(2);
  expect(frames[0].expectedFingerprint).toBeUndefined();
  expect(frames[1]).toMatchObject({ jumpHostId: 'jump', probeExitIp: true, expectedFingerprint: fingerprint, host: 'db.corp.internal' });
});

test('ProxyJump 测试、保存和连接按主机 ID 区分相同的内网地址', async ({ page }) => {
  const host = (id: string, address: string, jumpHostId?: string) => ({
    id, name: id, group: '测试', host: address, port: 22, username: 'root', jumpHostId,
    authMethod: 'password', initialCommand: '', termType: 'xterm-256color', encoding: 'utf-8',
    fingerprint: 'SHA256:' + id[0].repeat(43), location: null, system: null, hasCredential: true, updatedAt: Date.now(),
  });
  const hosts = [host('east', 'a.example'), host('west', 'b.example'),
    host('alpha', '192.168.1.10', 'east'), host('beta', '192.168.1.10', 'west')];
  const system = { family: 'linux', distribution: 'debian', name: 'Debian', architecture: 'x86_64', version: '13' };
  const location = { ip: '8.8.8.8', city: 'Tokyo', country: 'Japan', countryCode: 'JP', latitude: 35.68, longitude: 139.69 };
  Object.assign(hosts[3], { system });
  const lookup = Promise.withResolvers<void>();
  let locating = false;
  const frames: any[] = [];
  const saves: any[] = [];
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/auth/me') return route.fulfill({ json: { account: { username: 'Test' }, provider: 'cloudflare' } });
    if (path === '/api/session') return route.fulfill({ json: { ticket: 'test', sessionId: crypto.randomUUID() } });
    if (path === '/api/hosts') return route.fulfill({ json: { hosts } });
    if (path.endsWith('/system')) {
      expect(path).toBe('/api/hosts/beta/system');
      expect(request.postDataJSON()).toEqual({ ...system, exitIp: location.ip, jumpHostId: 'west', updatedAt: hosts[3].updatedAt });
      locating = true;
      await lookup.promise;
      Object.assign(hosts[3], { location });
      return route.fulfill({ json: { host: hosts[3] } });
    }
    if (path.endsWith('/credentials')) {
      expect(path).toBe('/api/hosts/beta/credentials');
      expect(request.postDataJSON()).toEqual({ jumpHostId: 'west' });
      return route.fulfill({ json: { password: 'beta-password' } });
    }
    if (request.method() === 'PUT') {
      saves.push({ path, ...request.postDataJSON() });
      return route.fulfill({ json: { host: hosts[3] } });
    }
    return route.fulfill({ json: { keys: [], snippets: [], rules: [] } });
  });
  await page.routeWebSocket('**/api/ssh?*', ws => ws.onMessage(raw => {
    const frame = JSON.parse(String(raw));
    if (frame.type === 'connect') {
      frames.push(frame);
      ws.send(JSON.stringify({ type: 'ready' }));
      if (frame.probeExitIp) ws.send(JSON.stringify({ type: 'system_info', system, exitIp: location.ip }));
    }
  }));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const row = page.locator('.host-row').filter({ hasText: 'beta' });
  await expect(row).toContainText('经 west');
  await expect(row.locator('.host-location-refresh')).toHaveCount(0);
  await row.locator('.host-row-action').first().click();
  const form = page.locator('#cloud-host-form');
  const jump = form.locator('[name=jumpHostId]');
  await expect(jump).toHaveValue('west');
  await expect(jump.locator('option')).toHaveCount(3);
  await expect(form.locator('.host-form-disclosure')).toContainText('出口 IP');
  await form.locator('#test-cloud-host').click();
  await expect(form.locator('#host-form-error')).toContainText('成功');
  await form.locator('#save-cloud-host').click();
  await row.locator('.connect-host').click();
  await expect.poll(() => saves.length).toBe(2);
  for (const save of saves) expect(save).toMatchObject({ path: '/api/hosts/beta', jumpHostId: 'west', fingerprint: hosts[3].fingerprint });
  expect(frames).toHaveLength(2);
  expect(frames[0].probeExitIp).toBeUndefined();
  expect(frames[1].probeExitIp).toBe(true);
  for (const frame of frames) expect(frame).toMatchObject({
    host: '192.168.1.10', jumpHostId: 'west', password: 'beta-password', expectedFingerprint: hosts[3].fingerprint,
  });
  await expect(page.locator('#jump-host')).toHaveValue('west');
  // 模拟用户先返回总览、公共定位稍后才完成，验证无需再刷新一次。
  await expect.poll(() => locating).toBe(true);
  await page.locator('.home-back').filter({ hasText: '主机总览' }).click();
  await expect(page.locator('#refresh-hosts')).toBeEnabled();
  lookup.resolve();
  await expect(row.locator('.country-flag')).toHaveAttribute('src', '/flags/jp.svg');
  await expect(row).toContainText('经 west');
  await expect(row.locator('.host-location-text')).toHaveText('Tokyo');
  await expect(page.locator('#region-count')).toHaveText('1 个国家 / 地区');
  await expect(page.locator('#host-globe .globe-marker')).toHaveAttribute('aria-label', '连接 beta，Tokyo');
  await expect(page.locator('#host-globe .globe-marker')).toBeVisible();
  await expect(page.locator('.host-row').filter({ hasText: 'alpha' }).locator('.country-flag')).toHaveCount(0);
});
