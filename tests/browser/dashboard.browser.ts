import { expect, test } from '@playwright/test';

test('Dashboard 核心客户端交互可在真实浏览器执行', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page.getByText('Task queue', { exact: true }).first()).toBeVisible();

    await page.locator('#theme-select').selectOption('dark');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await page.evaluate(() => localStorage.getItem('supertask-theme'))).toBe('dark');

    await page.getByRole('button', { name: '中', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(page.getByText('任务队列', { exact: true }).first()).toBeVisible();

    const createTaskButton = page.locator('button[onclick="openTaskCreator()"]');
    await createTaskButton.click();
    await expect(page.locator('#task-dialog')).toBeVisible();
    await expect(page.locator('#task-name')).toBeFocused();

    expect(pageErrors).toEqual([]);
});

const SEEDED_SESSION_COMMAND = "cd '/tmp/browser project' && /opt/opencode-v1/opencode --session ses_browserSeed1";

test('继续会话命令在异步读取后仍写入剪贴板', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.goto('/');
    await page.locator('button[onclick^="copySessionCommand("]').first().click();
    await expect(page.locator('#toast-region .toast.ok')).toBeVisible();
    expect(await page.evaluate('navigator.clipboard.readText()')).toBe(SEEDED_SESSION_COMMAND);
});

test('剪贴板被拒绝时回退到手动复制对话框', async ({ page }) => {
    await page.addInitScript(`
        const denied = () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
        Object.defineProperty(navigator, 'clipboard', { value: { write: denied, writeText: denied } });
        document.execCommand = () => false;
    `);
    await page.goto('/');
    await page.locator('button[onclick^="copySessionCommand("]').first().click();
    await expect(page.locator('#copy-dialog')).toBeVisible();
    await expect(page.locator('#copy-manual')).toHaveValue(SEEDED_SESSION_COMMAND);
    await expect(page.locator('#copy-manual')).toBeFocused();
});

test('系统设置可保存单位换算后为小数的合法配置并展示 4 组件健康度', async ({ page }) => {
    await page.goto('/system');
    await expect(page.locator('[data-health-component]')).toHaveCount(4);
    await expect(page.locator('#to')).toHaveValue('1.5');
    await expect(page.locator('#wcl')).toHaveValue('0.5');
    const saved = page.waitForRequest((request) => request.url().endsWith('/api/config') && request.method() === 'PUT');
    await page.locator('#config-form button[type="submit"]').first().click();
    const body = (await saved).postDataJSON() as { worker: { taskTimeoutMs: number }; watchdog: { cleanupIntervalMs: number } };
    expect(body.worker.taskTimeoutMs).toBe(90_000);
    expect(body.watchdog.cleanupIntervalMs).toBe(1_800_000);
    await expect(page.locator('#toast-region .toast.ok')).toBeVisible();
});

test('编辑非整 0.1 秒时长的任务可以直接保存', async ({ page }) => {
    await page.goto('/');
    const row = page.locator('tr', { hasText: 'Odd durations' });
    await row.locator('button[onclick^="openTaskEditor("]').click();
    await expect(page.locator('#task-dialog')).toBeVisible();
    const saved = page.waitForResponse((response) => /\/api\/tasks\/\d+$/.test(response.url()) && response.request().method() === 'PUT');
    await page.locator('#task-dialog button[type="submit"]').click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(JSON.parse(response.request().postData() ?? '{}')).toMatchObject({
        agent: 'build', retryBackoff: '12.345s', timeout: '1.25s',
    });
});

test('右侧 Inspector 抽屉展示依赖拓扑、2.4.3 步骤/Token/工具轨迹与错误摘要', async ({ page }) => {
    await page.goto('/');
    // 失败任务在列表中直接显示首行真实工具错误
    await expect(page.locator('.task-error-line')).toContainText('bash: Missing STAGING_TOKEN environment variable');

    // 点击已完成任务打开右侧 Inspector
    await page.locator('tr[data-task-row]', { hasText: 'Resumable run' }).click();
    await expect(page.locator('#inspector-drawer')).toHaveClass(/open/);
    await expect(page.locator('.dep-strip')).toContainText('Odd durations');

    // 切换到实时输出 Tab 按需拉取日志与 2.4.3 指标
    await page.locator('#inspector-tabs button').nth(1).click();
    await expect(page.locator('.log-metrics')).toContainText('640');
    await expect(page.locator('.tool-timeline')).toContainText('src/auth/session.ts');
    await expect(page.locator('.log-pre').last()).toContainText('All authentication checks passed');

    // Esc 关闭抽屉
    await page.keyboard.press('Escape');
    await expect(page.locator('#inspector-drawer')).not.toHaveClass(/open/);
});

test('服务端搜索、多选批量操作条与 /runs 按需行内日志展开正常工作', async ({ page }) => {
    await page.goto('/');

    // 快捷键 `/` 聚焦搜索并触发服务端检索
    await page.keyboard.press('/');
    await expect(page.locator('#task-search-input')).toBeFocused();
    await page.locator('#task-search-input').fill('staging');
    await expect(page.locator('tr[data-task-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-task-row]').first()).toContainText('Deploy staging preview');

    // 清除搜索后测试多选浮动条
    await page.locator('#task-search-input').fill('');
    await expect(page.locator('tr[data-task-row]')).toHaveCount(3);
    await page.locator('input[data-task-check]').first().check();
    await expect(page.locator('#batch-bar')).toBeVisible();
    await page.locator('#batch-bar button', { hasText: 'Clear' }).click();
    await expect(page.locator('#batch-bar')).toBeHidden();

    // /runs 页首屏不内联日志，点击后在对应 run 下方按需展开
    await page.goto('/runs');
    const firstLogRow = page.locator('tr.run-log-row').first();
    await expect(firstLogRow).toBeHidden();
    await page.locator('button[onclick^="toggleRunLog("]').first().click();
    await expect(firstLogRow).toBeVisible();
    await expect(firstLogRow).toContainText('Missing STAGING_TOKEN');
});

test('/runs 展开超长单行命令仅在命令框内横向滚动，不撑破表格与右侧操作列', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/runs');

    const firstLogRow = page.locator('tr.run-log-row').first();
    await page.locator('button[onclick^="toggleRunLog("]').first().click();
    await expect(firstLogRow).toBeVisible();

    const commandPre = firstLogRow.locator('.log-pre.command');
    await expect(commandPre).toBeVisible();

    // 确认测试夹具确实产生超长单行命令，且仅在命令框自身内部横向滚动
    const commandScroll = await commandPre.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
    }));
    expect(commandScroll.scrollWidth).toBeGreaterThan(commandScroll.clientWidth);

    // 表格容器不得因展开长命令出现整表撑宽
    const tableWrap = page.locator('.table-wrap').first();
    const wrapScroll = await tableWrap.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
    }));
    expect(wrapScroll.scrollWidth).toBeLessThanOrEqual(wrapScroll.clientWidth + 2);

    // 命令框与最右侧操作按钮必须完整落在表格容器视口内
    const wrapBox = await tableWrap.boundingBox();
    const commandBox = await commandPre.boundingBox();
    const rightActionBox = await page.locator('tr.run-summary-row').first().locator('button[onclick^="openRunInspector("]').boundingBox();
    expect(wrapBox).not.toBeNull();
    expect(commandBox).not.toBeNull();
    expect(rightActionBox).not.toBeNull();
    expect(commandBox!.x + commandBox!.width).toBeLessThanOrEqual(wrapBox!.x + wrapBox!.width + 2);
    expect(rightActionBox!.x + rightActionBox!.width).toBeLessThanOrEqual(wrapBox!.x + wrapBox!.width + 2);
});
