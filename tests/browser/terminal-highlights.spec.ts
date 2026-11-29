import { test, expect, type Locator, type Page } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

const RED = 'rgb(255, 123, 130)';

function paintedText(row: Locator, color: string): Promise<string> {
  return row.locator('span').evaluateAll((cells, value) => cells
    .filter((cell) => (cell as HTMLElement).style.color === value)
    .map((cell) => cell.textContent)
    .join(''), color);
}

async function openTerminal(page: Page) {
  const fixture = await fileFixture(page);
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  const toggle = page.locator('#terminal-highlight');
  await expect(toggle).toBeVisible();
  await expect.poll(() => fixture.calls.findLast((call) => call.type === 'resize')?.cols).toBeGreaterThan(20);
  return {
    toggle,
    rows: page.locator('#terminal .xterm-rows > div'),
    cols: () => Number(fixture.calls.findLast((call) => call.type === 'resize')?.cols),
    send: (text: string) => fixture.sshSockets.at(-1)!.send(Buffer.from(text)),
  };
}

test('SSH 输出按语义着色，保留原文和 ANSI，并支持切换主题', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text: string) => { document.body.dataset.testClipboard = text; },
    } });
  });
  const { toggle, rows, send } = await openTerminal(page);
  send('12:34:56 INFO 服务启动\r\nHTTP/2 200 /应用/日志\r\n');
  send('中文😀 ER');
  send('ROR HTTP/2 503\r\nWARN 10.0.0.2 /var/log\r\n\x1b[32mERROR\x1b[0m 原色\r\n');
  const error = rows.filter({ hasText: 'HTTP/2 503' });
  const warning = rows.filter({ hasText: '10.0.0.2' });
  const ansi = rows.filter({ hasText: '原色' });
  await expect(error).toHaveText('中文😀 ERROR HTTP/2 503');
  await expect.poll(() => paintedText(error, RED)).toBe('ERRORHTTP/2 503');
  await expect.poll(() => paintedText(warning, 'rgb(245, 199, 107)')).toBe('WARN');
  await expect.poll(() => paintedText(warning, 'rgb(112, 183, 255)')).toBe('10.0.0.2');
  await expect.poll(() => paintedText(warning, 'rgb(198, 156, 255)')).toBe('/var/log');
  const info = rows.filter({ hasText: '服务启动' });
  const success = rows.filter({ hasText: 'HTTP/2 200' });
  await expect.poll(() => paintedText(info, 'rgb(135, 155, 167)')).toBe('12:34:56');
  await expect.poll(() => paintedText(info, 'rgb(103, 216, 231)')).toBe('INFO');
  await expect.poll(() => paintedText(success, 'rgb(105, 230, 180)')).toBe('HTTP/2 200');
  await expect.poll(() => paintedText(success, 'rgb(198, 156, 255)')).toBe('/应用/日志');
  await expect(ansi.locator('.xterm-fg-2')).toHaveText('ERROR');
  await expect.poll(() => paintedText(ansi, RED)).toBe('');
  await page.addStyleTag({ content: '#snippet-panel, #toast-region { display: none !important; }' });
  await page.locator('#command-editor-close').click();
  await page.locator('#terminal-card').screenshot({ path: testInfo.outputPath('semantic-highlighting.png') });

  const screen = page.locator('#terminal .xterm-screen');
  await screen.click({ button: 'right', position: { x: 10, y: 12 } });
  await page.getByRole('menuitem', { name: '全选', exact: true }).click();
  await page.keyboard.press('Control+c');
  await expect(page.locator('body')).toHaveAttribute('data-test-clipboard', /中文😀 ERROR HTTP\/2 503/);

  await page.locator('#theme-toggle').click();
  await expect.poll(() => paintedText(error, 'rgb(198, 61, 75)')).toBe('ERRORHTTP/2 503');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => paintedText(error, 'rgb(198, 61, 75)')).toBe('');
  await expect(error).toHaveText('中文😀 ERROR HTTP/2 503');
  await toggle.click();
  await expect.poll(() => paintedText(error, 'rgb(198, 61, 75)')).toBe('ERRORHTTP/2 503');
  await toggle.click();
  await page.reload();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
});

test('跨软换行着色，光标重写与全屏应用不会留下错误颜色', async ({ page }) => {
  const { cols, rows, send } = await openTerminal(page);
  send(`${' '.repeat(cols() - 2)}ER`);
  send('ROR wrapped\r\nERROR overwritten');
  await expect.poll(() => paintedText(rows.filter({ hasText: /ER$/ }), RED)).toBe('ER');
  await expect.poll(() => paintedText(rows.filter({ hasText: 'ROR wrapped' }), RED)).toBe('ROR');
  await expect.poll(() => paintedText(rows.filter({ hasText: 'overwritten' }), RED)).toBe('ERROR');
  send('\r\x1b[2Knormal\r\n');
  await expect(rows.filter({ hasText: 'normal' })).toBeVisible();
  await expect.poll(() => paintedText(rows.filter({ hasText: 'normal' }), RED)).toBe('');

  send('\x1b[?1049hERROR in full screen');
  const alternate = rows.filter({ hasText: 'ERROR in full screen' });
  await expect(alternate).toBeVisible();
  await expect.poll(() => paintedText(alternate, RED)).toBe('');
  send('\x1b[?1049l');
  await expect(alternate).toHaveCount(0);
  await expect.poll(() => paintedText(rows.filter({ hasText: 'ROR wrapped' }), RED)).toBe('ROR');
  send('\x1b[2J\x1b[HERROR after erase');
  await expect(rows.filter({ hasText: 'ROR wrapped' })).toHaveCount(0);
  await expect.poll(() => paintedText(rows.filter({ hasText: 'after erase' }), RED)).toBe('ERROR');
});

test('滚动到历史输出时重新着色，清屏移除历史装饰', async ({ page }) => {
  const { rows, send } = await openTerminal(page);
  send(`ERROR scrollback\r\n${'ordinary output\r\n'.repeat(140)}WARN latest\r\n`);
  const history = rows.filter({ hasText: 'scrollback' });
  const latest = rows.filter({ hasText: 'latest' });
  await expect.poll(() => paintedText(latest, 'rgb(245, 199, 107)')).toBe('WARN');
  await expect(history).toHaveCount(0);
  await page.locator('.xterm-helper-textarea').focus();
  for (let i = 0; i < 12; i++) await page.keyboard.press('Shift+PageUp');
  await expect.poll(() => paintedText(history, RED)).toBe('ERROR');
  await page.locator('#clear-terminal').click();
  await expect(history).toHaveCount(0);
  await expect.poll(() => paintedText(page.locator('#terminal .xterm-rows'), RED)).toBe('');
});
