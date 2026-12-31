import { test, expect } from '@playwright/test';

test('定时任务按五分钟选择时间，编辑工作流、暂停、执行和查看日志', async ({ page }) => {
  const host = { id: 'abc', name: 'Tokyo', username: 'ops', host: '192.0.2.1', port: 22, group: 'test',
    fingerprint: 'SHA256:' + 'A'.repeat(43), hasCredential: true };
  let task: any;
  await page.route('**/api/**', route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const reply = (json: unknown) => route.fulfill({ json });
    if (path === '/api/auth/me') return reply({ account: { username: 'Admin' } });
    if (path === '/api/hosts') return reply({ hosts: [host, { ...host, id: 'xyz', name: 'Other', fingerprint: '' }] });
    if (path === '/api/tasks' && req.method() === 'GET') return reply({ tasks: task ? [task] : [] });
    if (path === '/api/tasks/test/runs') return reply({ runs: [{ id: 'run', status: 'failed', startedAt: 1000, finishedAt: 3100, slot: null,
      attempts: [{ step: 1, attempt: 1, command: 'echo ready', outcome: 'mismatch', stdout: '<b>invalid</b>', code: 0, startedAt: 1000, finishedAt: 1100 }] }] });
    if (path.endsWith('/toggle')) task.enabled = req.postDataJSON().enabled;
    else if (path.endsWith('/run')) task.lastStatus = 'failed';
    else if (path.startsWith('/api/tasks')) task = req.method() === 'DELETE' ? undefined : { ...req.postDataJSON(), id: 'test', version: 1 };
    return reply({ snippets: [], keys: [], rules: [] });
  });
  await page.goto('/');
  await expect(page.locator('#host-list')).toContainText('Tokyo');
  await page.locator('#rail-tasks').click();
  await expect(page.locator('#rail-tasks')).toHaveAttribute('aria-current', 'page');
  const root = page.locator('.tasks-page');
  const click = (name: string) => root.getByRole('button', { name, exact: true }).click();
  await expect(root).toContainText('每 5 分钟');
  await click('＋ 新建任务');
  await root.getByLabel('任务名称').fill('服务巡检');
  await expect(root.locator('option[value="xyz"]')).toHaveJSProperty('disabled', true);
  await root.getByLabel('目标主机').selectOption('abc');
  expect(await root.getByLabel('分钟', { exact: true }).locator('option').allTextContents()).toEqual(['00','05','10','15','20','25','30','35','40','45','50','55']);
  await root.getByLabel('分钟', { exact: true }).selectOption({ label: '35' });
  await root.getByLabel('SSH 命令').fill('echo ready');
  await root.getByLabel('成功条件').selectOption('regex');
  await root.getByPlaceholder('^active$').fill('^ready$');
  await root.getByLabel('失败后重试').selectOption('2');
  await root.getByLabel('最终失败时执行').fill('echo error');
  await click('＋ 添加步骤');
  await root.getByLabel('SSH 命令').last().fill('uptime');
  expect(await root.locator('dialog').evaluate(d => d.scrollWidth <= d.clientWidth)).toBeTruthy();
  await click('保存任务');
  await expect(root.locator('.task-row')).toContainText('09:35');
  expect(task.steps[0]).toMatchObject({ check: 'regex', pattern: '^ready$', retries: 2, fallback: 'echo error' });
  await click('编辑');
  await expect(root.getByLabel('SSH 命令').last()).toHaveValue('uptime');
  await click('取消');
  await click('暂停');
  await expect(root).toContainText('已暂停');
  page.on('dialog', dialog => dialog.accept());
  await click('立即执行');
  await expect(root.locator('dialog')).toContainText('输出不匹配');
  await expect(root.locator('pre')).toContainText('<b>invalid</b>');
  await click('关闭');
  await click('删除');
  await expect(root).toContainText('还没有定时任务');
  await page.locator('#rail-overview').click();
  await expect(root).toBeHidden();
});
