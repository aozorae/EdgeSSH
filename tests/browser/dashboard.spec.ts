import { test, expect, type Page } from '@playwright/test';

const host = {
  id: 'alpha', name: 'Tokyo production', host: '192.0.2.10', port: 2222, username: 'deploy',
  group: '生产环境', authMethod: 'publickey', initialCommand: 'tmux attach', termType: 'xterm-256color',
  encoding: 'utf-8', fingerprint: `SHA256:${'A'.repeat(43)}`, system: null,
  location: { countryCode: 'JP', country: 'Japan', city: 'Tokyo', latitude: 35.68, longitude: 139.69 },
  hasCredential: true, updatedAt: Date.now(),
};

async function dashboardFixture(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/me') {
      return route.fulfill({ json: { account: { username: 'Administrator' }, provider: 'cloudflare' } });
    }
    if (path === '/api/hosts') return route.fulfill({ json: { hosts: [host] } });
    if (path === '/api/snippets') return route.fulfill({ json: { snippets: [] } });
    if (path === '/api/keychain') return route.fulfill({ json: { keys: [] } });
    if (path === '/api/forward-rules') return route.fulfill({ json: { rules: [] } });
    if (path === '/api/forwarding') return route.fulfill({ json: { previewAvailable: false } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
}

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`地球旋转按钮循环并遵循系统偏好：${reducedMotion}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    await dashboardFixture(page);
    const button = page.locator('#pause-globe');
    const canvas = page.locator('#host-globe canvas');
    await expect(canvas).toBeVisible();
    await button.scrollIntoViewIfNeeded();
    const snapshot = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
    const checkMotion = async (moving: boolean) => {
      const before = await snapshot();
      if (moving) {
        await expect.poll(async () => (await snapshot()) !== before).toBe(true);
      } else {
        // 跨多帧比较，防止暂停后调度器又启动旋转。
        await page.waitForTimeout(250);
        expect(await snapshot()).toBe(before);
      }
    };
    await expect(button).toHaveText('暂停旋转');
    await checkMotion(reducedMotion === 'no-preference');
    await button.click();
    await expect(button).toHaveText('继续旋转');
    await checkMotion(false);
    await button.click();
    await expect(button).toHaveText('强制旋转');
    await checkMotion(reducedMotion === 'no-preference');
    await button.click();
    await expect(button).toHaveText('暂停旋转');
    await canvas.hover();
    await checkMotion(true);
    const marker = page.locator('.globe-marker');
    await marker.focus();
    await checkMotion(false);
    await expect(marker).toBeFocused();
    await button.focus();
    await checkMotion(true);
    await button.click();
    await expect(button).toHaveText('继续旋转');
    await checkMotion(false);
  });
}

test('侧栏仅保留总览主机入口，切换后仍可搜索和添加主机', async ({ page }) => {
  await dashboardFixture(page);

  const navigation = page.getByRole('navigation', { name: '主导航' });
  const overview = navigation.getByRole('button', { name: '总览', exact: true });
  await expect(overview).toHaveCount(1);
  await expect(navigation.getByRole('button', { name: '主机', exact: true })).toHaveCount(0);
  await expect(page.locator('#rail-hosts')).toHaveCount(0);
  await expect(overview).toHaveAttribute('aria-current', 'page');

  await navigation.getByRole('button', { name: '文件管理', exact: true }).click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'files');
  await overview.click();
  await expect(page.locator('body')).toHaveAttribute('data-view', 'dashboard');
  await expect(overview).toHaveAttribute('aria-current', 'page');
  await expect(navigation.locator('[aria-current="page"]')).toHaveCount(1);
  await expect(page.locator('#host-list')).toContainText(host.name);

  const search = page.getByRole('searchbox', { name: '搜索主机' });
  await search.fill('no-matching-host');
  await expect(page.locator('#host-list')).toContainText('没有匹配的主机');
  await search.fill('Tokyo');
  await expect(page.locator('#host-list')).toContainText(host.name);
  await page.getByRole('button', { name: '＋ 添加主机', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '添加主机' })).toBeVisible();
});

test('主机列表编辑打开正确弹窗并回填资料', async ({ page }) => {
  await dashboardFixture(page);

  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();

  const editor = page.getByRole('dialog', { name: '编辑主机' });
  await expect(editor).toBeVisible();
  await expect(editor.getByLabel('名称')).toHaveValue(host.name);
  await expect(editor.getByLabel('主机地址')).toHaveValue(host.host);
  await expect(editor.getByLabel('SSH 用户名')).toHaveValue(host.username);
  await expect(editor.getByLabel('端口')).toHaveValue(String(host.port));
  await expect(editor.locator('select[name="authMethod"]')).toHaveValue(host.authMethod);
  await expect(editor.locator('textarea[name="privateKey"]')).toHaveValue('');
  await expect(page.locator('dialog[aria-labelledby="forward-key-heading"]')).not.toHaveAttribute('open', '');

  await editor.getByRole('button', { name: '取消' }).click();
  await expect(editor).toBeHidden();
  await page.getByRole('button', { name: '编辑 Tokyo production' }).click();
  await expect(editor).toBeVisible();
});

test('未选首页配色时沿用浅色终端偏好，手动选择后独立记忆', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('workers-webssh.theme', 'light'));
  await dashboardFixture(page);
  const body = page.locator('body');
  await expect(body).toHaveAttribute('data-dashboard-palette', 'white');
  await page.locator('#dashboard-theme').click();
  await page.reload();
  await expect(body).toHaveAttribute('data-dashboard-palette', 'mint');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
});

test('首页图标循环切换配色，暂停的地球也同步更新，刷新后保留选择', async ({ page }) => {
  await dashboardFixture(page);
  const toggle = page.getByRole('button', { name: '切换首页配色' });
  const canvas = page.locator('#host-globe canvas');
  const terminalTheme = await page.locator('html').getAttribute('data-theme');
  const background = () => page.locator('#dashboard').evaluate(el => getComputedStyle(el).backgroundColor);
  const globe = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
  await expect(toggle).toHaveText('');
  await expect(canvas).toBeVisible();
  expect(await background()).toBe('rgb(8, 11, 16)');
  await page.locator('#pause-globe').click();
  const before = await globe();
  await toggle.click();
  expect(await background()).toBe('rgb(16, 16, 17)');
  expect(await globe()).not.toBe(before);
  await expect(page.locator('#pause-globe')).toHaveAttribute('aria-pressed', 'true');
  await toggle.click();
  await page.reload();
  await expect(toggle).toBeVisible();
  expect(await background()).toBe('rgb(9, 15, 30)');
  await toggle.click();
  expect(await background()).toBe('rgb(250, 251, 253)');
  await toggle.click();
  expect(await background()).toBe('rgb(8, 11, 16)');
  expect(await page.locator('html').getAttribute('data-theme')).toBe(terminalTheme);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const [palette, background, surface] of [
  ['white', 'rgb(250, 251, 253)', 'rgb(255, 255, 255)'],
  ['mint', 'rgb(8, 11, 16)', 'rgb(17, 24, 32)'],
  ['orange', 'rgb(16, 16, 17)', 'rgb(25, 25, 27)'],
  ['blue', 'rgb(9, 15, 30)', 'rgb(17, 28, 49)'],
]) {
  test(`管理页和弹窗沿用总览配色，终端保持独立：${palette}`, async ({ page }) => {
    const scheme = palette === 'white' ? 'light' : 'dark';
    const terminal = scheme === 'light' ? 'dark' : 'light';
    await page.addInitScript(({ palette, terminal }) => {
      localStorage.setItem('workers-webssh.dashboardPalette', palette);
      localStorage.setItem('workers-webssh.theme', terminal);
    }, { palette, terminal });
    await dashboardFixture(page);
    const dashboard = page.locator('#dashboard');
    const toggle = page.locator('#dashboard-theme');
    await expect(dashboard).toHaveCSS('background-color', background);

    for (const [view, panel, create] of [
      ['files', '.files-browser'],
      ['snippets', '.snippet-page .snippet-search', '.snippet-page [data-new]'],
      ['keychain', '.keychain-toolbar input', '.keychain-page [data-new]'],
      ['forward', '.forward-empty', '[data-new-rule]'],
      ['agent-cli', '.agent-cli-command'],
    ]) {
      await page.locator(`#rail-${view}`).click();
      await expect(page.locator('body')).toHaveAttribute('data-view', view);
      await expect(dashboard).toHaveCSS('background-color', background);
      await expect(toggle).toBeVisible();
      const card = page.locator(panel).first();
      await expect(card).toBeVisible();
      await expect(card).toHaveCSS('background-color', surface);
      await expect(card).toHaveCSS('color-scheme', scheme);
      if (view === 'forward') {
        const track = page.locator('.forward-switch');
        const line = await track.evaluate(el => getComputedStyle(el).borderTopColor);
        await expect(track).toHaveCSS('background-color', line);
      }
      if (create) {
        await page.locator(create).click();
        const dialog = page.getByRole('dialog');
        await expect(dialog).toHaveCSS('color-scheme', scheme);
        await expect(dialog).toHaveCSS('background-color', view === 'snippets' ? background : surface);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
      }
    }

    await toggle.click();
    await expect(dashboard).not.toHaveCSS('background-color', background);
    await page.locator('#quick-connect').click();
    await expect(page.locator('#connection-panel')).toHaveClass(/\bopen\b/);
    await expect(page.locator('html')).toHaveAttribute('data-theme', terminal);
    await expect(page.locator('#terminal-card')).toHaveCSS('background-color',
      terminal === 'light' ? 'rgb(255, 255, 255)' : 'rgb(8, 13, 18)');
  });
}
