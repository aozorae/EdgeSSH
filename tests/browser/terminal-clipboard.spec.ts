import { test, expect, type Page } from '@playwright/test';
import { connectFiles, fileFixture } from './file-fixture';

async function terminalFixture(page: Page) {
  await page.addInitScript(() => {
    const state = {
      writes: [] as string[],
      readValue: '',
      deny: false,
      denyRead: false,
      fallback: true,
      legacy: [] as string[],
    };
    (window as any).__clipboardTest = state;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => {
        if (state.deny) throw new DOMException('denied', 'NotAllowedError');
        state.writes.push(text);
      },
      readText: async () => {
        if (state.denyRead) throw new DOMException('denied', 'NotAllowedError');
        return state.readValue;
      },
    } });
    document.execCommand = (command: string) => {
      if (command !== 'copy' || !state.fallback) return false;
      state.legacy.push((document.activeElement as HTMLTextAreaElement).value);
      return true;
    };
  });
  const fixture = await fileFixture(page);
  await expect(page.locator('#files-host')).toBeEnabled();
  await expect(page.locator('#files-host option[value="alpha"]')).toHaveCount(1);
  await connectFiles(page);
  await page.locator('#files-terminal').click();
  // Keep this test focused on terminal hit testing, not the floating snippets UI.
  await page.addStyleTag({ content: '#snippet-panel { display: none !important; }' });
  await expect.poll(() => fixture.calls.some((call) => call.type === 'connect')).toBe(true);
  await expect(page.locator('#terminal-tools')).toBeVisible();
  fixture.sshSockets[0].send(Buffer.from('clipboard-regression-output\r\n'));
  await expect(page.locator('.xterm-rows')).toContainText('clipboard-regression-output');
  return fixture;
}

async function selectAll(page: Page) {
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 25, y: 10 } });
  await page.getByRole('menuitem', { name: '全选', exact: true }).click();
}

const clipboard = (page: Page) => page.evaluate(() => (window as any).__clipboardTest);

test('终端不同位置右键均可复制，输出及焦点变化不丢失菜单选区', async ({ page }) => {
  const fixture = await terminalFixture(page);
  await selectAll(page);
  const screen = page.locator('.xterm-screen');
  const bounds = (await screen.boundingBox())!;
  for (const position of [{ x: 5, y: 5 }, { x: bounds.width / 2, y: 18 }, { x: bounds.width - 8, y: bounds.height - 8 }]) {
    await screen.click({ button: 'right', position });
    await expect(page.getByRole('menuitem', { name: '复制', exact: true })).toBeEnabled();
    fixture.sshSockets[0].send(Buffer.from('live output\r\n'));
    await page.getByRole('menuitem', { name: '复制', exact: true }).click();
    expect((await clipboard(page)).writes.at(-1)).toContain('clipboard-regression-output');
    await selectAll(page);
  }
  // No selected output or right-button mouse report is sent back to the server.
  expect(fixture.calls.filter((call) => call.type === 'input')).toEqual([]);
});

test('鼠标拖选文本后右键一次即可复制', async ({ page }) => {
  await terminalFixture(page);
  const row = page.locator('.xterm-rows > div').filter({ hasText: 'clipboard-regression-output' }).first();
  const bounds = (await row.boundingBox())!;
  await page.mouse.move(bounds.x + 1, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 140, bounds.y + bounds.height / 2, { steps: 12 });
  await page.mouse.up();
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 10, y: 45 } });
  await expect(page.getByRole('menuitem', { name: '复制', exact: true })).toBeEnabled();
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  expect((await clipboard(page)).writes.at(-1)).toMatch(/^clipboard/);
});

test('Ctrl+C/Ctrl+Insert 复制选区，无选区 Ctrl+C 保留中断', async ({ page }) => {
  const fixture = await terminalFixture(page);
  await page.locator('.xterm-helper-textarea').focus();
  await page.keyboard.press('Control+c');
  await expect.poll(() => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data)).toEqual(['\x03']);
  await selectAll(page);
  for (const key of ['Control+c', 'Control+Insert', 'Control+Shift+C', 'Meta+c']) {
    await page.keyboard.press(key);
  }
  await expect.poll(async () => (await clipboard(page)).writes.length).toBe(4);
  expect((await clipboard(page)).writes.every((text: string) => text.includes('clipboard-regression-output'))).toBe(true);
  expect(fixture.calls.filter((call) => call.type === 'input').map((call) => call.data)).toEqual(['\x03']);
});

test('右键粘贴支持换行归一化、括号粘贴模式及空值/拒绝权限提示', async ({ page }) => {
  const fixture = await terminalFixture(page);
  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data);

  // 普通粘贴：CRLF 归一化为 CR，且清掉已有选区
  await selectAll(page);
  await page.evaluate(() => { (window as any).__clipboardTest.readValue = 'echo one\r\necho two'; });
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(page.getByRole('menuitem', { name: '粘贴', exact: true })).toBeEnabled();
  await page.getByRole('menuitem', { name: '粘贴', exact: true }).click();
  await expect.poll(() => inputs().at(-1)).toBe('echo one\recho two');

  // 粘贴后选区已清空，再右键时复制/剪切/取消选择应禁用
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(page.getByRole('menuitem', { name: '复制', exact: true })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '剪切', exact: true })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '取消选择', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');

  // 括号粘贴模式（DECSET 2004）
  fixture.sshSockets[0].send(Buffer.from('\x1b[?2004h'));
  await page.evaluate(() => { (window as any).__clipboardTest.readValue = 'ls -la\npwd'; });
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await page.getByRole('menuitem', { name: '粘贴', exact: true }).click();
  await expect.poll(() => inputs().at(-1)).toBe('\x1b[200~ls -la\rpwd\x1b[201~');

  // 空剪贴板提示且不发送输入
  const beforeEmpty = inputs().length;
  await page.evaluate(() => { (window as any).__clipboardTest.readValue = ''; });
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await page.getByRole('menuitem', { name: '粘贴', exact: true }).click();
  await expect(page.getByText('剪贴板为空。', { exact: true })).toBeVisible();
  expect(inputs().length).toBe(beforeEmpty);

  // 读取权限被拒提示
  await page.evaluate(() => { (window as any).__clipboardTest.denyRead = true; });
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await page.getByRole('menuitem', { name: '粘贴', exact: true }).click();
  await expect(page.getByText('粘贴失败，请检查浏览器剪贴板权限，或使用快捷键粘贴。', { exact: true })).toBeVisible();
});

test('粘贴快捷键拦截 Ctrl+V 控制字节，支持原生 paste 与回退且不重复粘贴', async ({ page }) => {
  const fixture = await terminalFixture(page);
  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data);
  const textarea = page.locator('.xterm-helper-textarea');
  await textarea.focus();

  // 原生 paste 事件直接写入终端且清空选区
  await selectAll(page);
  await textarea.evaluate((node) => {
    const data = new DataTransfer();
    data.setData('text/plain', 'native-paste-line\nnext');
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => inputs().at(-1)).toBe('native-paste-line\rnext');

  // Ctrl+V 伴随原生 paste 事件时，只发送一次，不发送 \x16，也不重复触发 Clipboard API
  await page.evaluate(() => { (window as any).__clipboardTest.readValue = 'fallback-should-not-duplicate'; });
  const beforeNativeShortcut = inputs().length;
  await textarea.evaluate((node) => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', ctrlKey: true, bubbles: true, cancelable: true }));
    const data = new DataTransfer();
    data.setData('text/plain', 'ctrl-v-native');
    node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(50);
  expect(inputs().slice(beforeNativeShortcut)).toEqual(['ctrl-v-native']);

  // 无原生 paste 事件的快捷键（如部分浏览器的 Ctrl+Shift+V / Shift+Insert）自动回退到 Clipboard API
  await page.evaluate(() => { (window as any).__clipboardTest.readValue = 'shortcut-fallback'; });
  const beforeFallback = inputs().length;
  await textarea.evaluate((node) => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'V', code: 'KeyV', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => inputs().slice(beforeFallback)).toEqual(['shortcut-fallback']);

  const beforeShiftInsert = inputs().length;
  await textarea.evaluate((node) => {
    node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Insert', code: 'Insert', shiftKey: true, bubbles: true, cancelable: true }));
  });
  await expect.poll(() => inputs().slice(beforeShiftInsert)).toEqual(['shortcut-fallback']);
  expect(inputs().some((data) => data.includes('\x16'))).toBe(false);
});

test('剪切支持命令行光标处退格删除，历史输出仅复制清选，无选区 Ctrl+X 保留', async ({ page }) => {
  const fixture = await terminalFixture(page);
  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data);
  const textarea = page.locator('.xterm-helper-textarea');
  await textarea.focus();

  // 无选区时 Ctrl+X 透传给远端程序（nano/emacs/bash）
  await page.keyboard.press('Control+x');
  await expect.poll(() => inputs()).toEqual(['\x18']);

  // 选中历史输出（非光标处）点击剪切：只复制并清空选区，不发送退格
  await selectAll(page);
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(page.getByRole('menuitem', { name: '剪切', exact: true })).toBeEnabled();
  await page.getByRole('menuitem', { name: '剪切', exact: true }).click();
  await expect.poll(async () => (await clipboard(page)).writes.at(-1)).toContain('clipboard-regression-output');
  await expect(page.getByText('已复制选中文字（历史输出区无法直接删除）。', { exact: true })).toBeVisible();
  expect(inputs()).toEqual(['\x18']);

  // 在当前光标行写入提示符与待剪切内容，拖选紧邻光标左侧的文字后用 Ctrl+X 剪切
  fixture.sshSockets[0].send(Buffer.from('$ echo hello'));
  const promptRow = page.locator('.xterm-rows > div').filter({ hasText: '$ echo hello' }).first();
  await expect(promptRow).toBeVisible();
  const rowBounds = (await promptRow.boundingBox())!;
  // 选中 "$ echo " 之后的 "hello"（从行中部拖到行尾空白，xterm 自动吸附到最后一个非空字符后即光标位置）
  const cellWidth = await page.evaluate(() => {
    const row = Array.from(document.querySelectorAll('.xterm-rows > div')).find((el) => el.textContent?.includes('$ echo hello'))!;
    const rect = row.getBoundingClientRect();
    const cols = Math.max(1, Math.round(rect.width / 8));
    return rect.width / cols;
  });
  await page.mouse.move(rowBounds.x + cellWidth * 7 + 1, rowBounds.y + rowBounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(rowBounds.x + cellWidth * 15, rowBounds.y + rowBounds.height / 2, { steps: 10 });
  await page.mouse.up();

  await page.keyboard.press('Control+x');
  await expect.poll(async () => (await clipboard(page)).writes.at(-1)).toBe('hello');
  await expect.poll(() => inputs().at(-1)).toBe('\x7f'.repeat(5));
  await expect(page.getByText('已剪切选中文字。', { exact: true })).toBeVisible();

  // 剪切写入失败时不删除原文、不清空选区
  fixture.sshSockets[0].send(Buffer.from('\r\n$ keepme'));
  await expect(page.locator('.xterm-rows')).toContainText('$ keepme');
  await selectAll(page);
  await page.evaluate(() => {
    (window as any).__clipboardTest.deny = true;
    (window as any).__clipboardTest.fallback = false;
  });
  const beforeFailedCut = inputs().length;
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await page.getByRole('menuitem', { name: '剪切', exact: true }).click();
  await expect(page.getByText('剪切失败，请检查浏览器剪贴板权限。', { exact: true })).toBeVisible();
  expect(inputs().length).toBe(beforeFailedCut);

  // 右键打开菜单后若远端输出移动了光标，点击剪切应只复制并清选，不误发退格
  await page.evaluate(() => { (window as any).__clipboardTest.deny = false; });
  fixture.sshSockets[0].send(Buffer.from('\r\n$ cutrace'));
  const raceRow = page.locator('.xterm-rows > div').filter({ hasText: '$ cutrace' }).first();
  await expect(raceRow).toBeVisible();
  const raceBounds = (await raceRow.boundingBox())!;
  await page.mouse.move(raceBounds.x + cellWidth * 2 + 1, raceBounds.y + raceBounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(raceBounds.x + cellWidth * 12, raceBounds.y + raceBounds.height / 2, { steps: 10 });
  await page.mouse.up();
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  fixture.sshSockets[0].send(Buffer.from(' moved\r\n'));
  const beforeMovedCut = inputs().length;
  await page.getByRole('menuitem', { name: '剪切', exact: true }).click();
  await expect.poll(async () => (await clipboard(page)).writes.at(-1)).toBe('cutrace');
  await expect(page.getByText('已复制选中文字（历史输出区无法直接删除）。', { exact: true }).last()).toBeVisible();
  expect(inputs().length).toBe(beforeMovedCut);
});

test('选择操作支持全选快捷键、取消选择、Ctrl+A 保留与菜单键盘导航', async ({ page }) => {
  const fixture = await terminalFixture(page);
  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data);
  const textarea = page.locator('.xterm-helper-textarea');
  await textarea.focus();

  // 普通 Ctrl+A 保留给远端 shell（行首）
  await page.keyboard.press('Control+a');
  await expect.poll(() => inputs()).toEqual(['\x01']);

  // Ctrl+Shift+A 全选，右键可用取消选择清空选区
  await page.keyboard.press('Control+Shift+A');
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(page.getByRole('menuitem', { name: '复制', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('menuitem', { name: '剪切', exact: true })).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('menuitem', { name: '取消选择', exact: true })).toBeFocused();
  await page.getByRole('menuitem', { name: '取消选择', exact: true }).click();

  // 取消选择后，复制/剪切/取消选择应禁用，默认聚焦到粘贴
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(page.getByRole('menuitem', { name: '复制', exact: true })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: '粘贴', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');

  // Meta+A 全选同样生效
  await textarea.focus();
  await page.keyboard.press('Meta+a');
  await page.keyboard.press('Control+c');
  await expect.poll(async () => (await clipboard(page)).writes.at(-1)).toContain('clipboard-regression-output');
  expect(inputs()).toEqual(['\x01']);

  // 切换英文后菜单项文案同步，断开连接后粘贴按钮禁用
  await page.locator('#language-toggle').click();
  fixture.sshSockets[0].close();
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 12 } });
  await expect(page.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Cut', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Paste', exact: true })).toBeDisabled();
  await expect(page.getByRole('menuitem', { name: 'Select all', exact: true })).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: 'Clear selection', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('全屏终端的菜单在全屏容器内可见', async ({ page }) => {
  await terminalFixture(page);
  await page.locator('#fullscreen-terminal').click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('terminal-card');
  await selectAll(page);
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 20, y: 15 } });
  await expect(page.locator('#terminal-card .terminal-context-menu')).toBeVisible();
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  expect((await clipboard(page)).writes.at(-1)).toContain('clipboard-regression-output');
});

test('菜单边缘定位、关闭及剪贴板降级和失败提示', async ({ page }) => {
  await terminalFixture(page);
  await selectAll(page);
  await page.evaluate(() => { (window as any).__clipboardTest.deny = true; });
  await page.locator('.xterm-screen').click({ button: 'right', position: { x: 8, y: 8 } });
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  await expect.poll(async () => (await clipboard(page)).legacy.length).toBe(1);
  expect((await clipboard(page)).legacy[0]).toContain('clipboard-regression-output');
  await page.evaluate(() => { (window as any).__clipboardTest.fallback = false; });
  await selectAll(page);
  const screen = page.locator('.xterm-screen');
  const bounds = (await screen.boundingBox())!;
  await screen.click({ button: 'right', position: { x: bounds.width - 2, y: bounds.height - 2 } });
  const menu = page.getByRole('menu');
  const menuBounds = (await menu.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(viewport.width);
  expect(menuBounds.y + menuBounds.height).toBeLessThanOrEqual(viewport.height);
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await screen.click({ button: 'right', position: { x: 12, y: 12 } });
  await page.getByRole('menuitem', { name: '复制', exact: true }).click();
  await expect(page.getByText('复制失败，请检查浏览器剪贴板权限。', { exact: true })).toBeVisible();
});

test('远端鼠标模式下普通右键传给 PTY，Shift+右键打开本地菜单', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'Physical mouse interaction');
  const fixture = await terminalFixture(page);
  const screen = page.locator('.xterm-screen');
  const terminal = page.locator('.xterm');
  const menu = page.getByRole('menu');
  const inputs = () => fixture.calls.filter((call) => call.type === 'input').map((call) => call.data).join('');

  fixture.sshSockets[0].send(Buffer.from('\x1b[?1000h\x1b[?1006h'));
  await expect(terminal).toHaveClass(/enable-mouse-events/);
  await screen.click({ button: 'right', position: { x: 25, y: 10 } });
  await expect.poll(inputs).toMatch(/\x1b\[<2;\d+;\d+M/);
  await expect.poll(inputs).toMatch(/\x1b\[<2;\d+;\d+m/);
  await expect(menu).toBeHidden();

  const before = inputs();
  await screen.click({ button: 'right', modifiers: ['Shift'], position: { x: 25, y: 10 } });
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  expect(inputs()).toBe(before);

  fixture.sshSockets[0].send(Buffer.from('\x1b[?1000l\x1b[?1006l'));
  await expect(terminal).not.toHaveClass(/enable-mouse-events/);
  await screen.click({ button: 'right', position: { x: 25, y: 10 } });
  await expect(menu).toBeVisible();
});
