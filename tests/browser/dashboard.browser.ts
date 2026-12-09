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

    await page.locator('#lang-select').selectOption('es');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByText('Cola de tareas', { exact: true }).first()).toBeVisible();

    await page.locator('#lang-select').selectOption('zh-CN');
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

test('模态弹窗内提交报错时 Error Toast 浮在 Top Layer 顶层且命中 elementFromPoint，同时共享行菜单正常开关', async ({ page }) => {
    await page.route('**/api/opencode/catalog*', async (route) => {
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                agents: [{ name: 'build', mode: 'primary' }],
                models: ['openai/gpt-5'],
                variantsByModel: {},
            }),
        });
    });

    await page.goto('/');

    // 顺带验证单共享浮动行菜单（点击打开 -> 菜单项可见 -> Esc 关闭）
    const menuTrigger = page.locator('button[data-menu-task-id]').first();
    await menuTrigger.click();
    const sharedMenu = page.locator('#global-row-menu');
    await expect(sharedMenu).toBeVisible();
    await expect(sharedMenu.locator('.menu-item').first()).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sharedMenu).toBeHidden();

    // 打开新建任务模态弹窗并提交不存在的目录，触发服务端 400 Error Toast
    await page.locator('button[onclick="openTaskCreator()"]').click();
    await expect(page.locator('#task-dialog')).toBeVisible();
    await page.locator('#task-name').fill('Top Layer Toast Check');
    await page.locator('#task-cwd').fill('/definitely-nonexistent-supertask-dir-99999');
    await page.locator('#task-prompt').fill('trigger invalid cwd error');
    await expect(page.locator('#task-agent')).toHaveValue('build');

    const failedSubmit = page.waitForResponse(
        (res) => res.url().endsWith('/api/tasks') && res.request().method() === 'POST',
    );
    await page.locator('#task-save').click();
    const submitRes = await failedSubmit;
    expect(submitRes.status()).toBe(400);

    // 弹窗仍保持打开，且错误 Toast 位于 Top Layer 顶层、不被 dialog/backdrop 遮挡
    await expect(page.locator('#task-dialog')).toBeVisible();
    const errorToast = page.locator('#toast-region .toast.error').last();
    await expect(errorToast).toBeVisible();

    const hitCheck = await errorToast.evaluate((toast) => {
        const region = toast.parentElement;
        if (!region) return null;
        const rect = toast.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const hit = toast.ownerDocument.elementFromPoint(cx, cy);
        return {
            popoverOpen: region.matches(':popover-open'),
            hitInsideToast: Boolean(hit && toast.contains(hit)),
            hitTag: hit?.tagName ?? null,
            hitClass: hit?.className ?? null,
        };
    });
    expect(hitCheck).not.toBeNull();
    expect(hitCheck!.popoverOpen).toBe(true);
    expect(hitCheck!.hitInsideToast).toBe(true);

    await page.locator('#task-dialog button[aria-label]').first().click();
    await expect(page.locator('#task-dialog')).toBeHidden();
});

test('SSE /api/events 断线时脉搏条提示重连中，重连收到 connected 后自动同步遗漏的新任务', async ({ page }) => {
    let sseAttempts = 0;
    let createdTaskId: number | null = null;
    const missedTaskName = `SSE Missed Sync ${Date.now()}`;

    await page.route('**/api/events', async (route) => {
        sseAttempts += 1;
        if (sseAttempts === 1) {
            await route.abort('connectionreset');
            return;
        }
        await route.continue();
    });

    try {
        await page.goto('/');

        // 首次 SSE 断线后，左侧脉搏条温和提示重连中，不刷屏弹 Toast
        const pulse = page.locator('#gateway-pulse');
        await expect(pulse).toHaveAttribute('data-sse-state', 'reconnecting');
        await expect(pulse).toContainText(/Reconnecting|重连中/);
        await expect(page.locator('#toast-region .toast')).toHaveCount(0);

        // 断线窗口期间通过 API 创建新任务（客户端处于断连态，收不到 task:changed 推送）
        const createRes = await page.request.post('/api/tasks', {
            data: {
                name: missedTaskName,
                cwd: process.cwd(),
                agent: 'build',
                prompt: 'created while sse disconnected',
            },
        });
        expect(createRes.status()).toBe(201);
        const body = await createRes.json() as { task: { id: number } };
        createdTaskId = body.task.id;

        // 浏览器自动重连收到 event: connected 后，脉搏条恢复且自动 softRefresh 补齐新任务
        await expect(pulse).toHaveAttribute('data-sse-state', 'connected', { timeout: 10_000 });
        await expect(page.locator('tr[data-task-row]', { hasText: missedTaskName })).toBeVisible({ timeout: 10_000 });
        expect(sseAttempts).toBeGreaterThanOrEqual(2);
    } finally {
        await page.unroute('**/api/events');
        if (createdTaskId !== null) {
            await page.request.delete(`/api/tasks/${createdTaskId}`);
        }
    }
});

test('Inspector 秒开骨架态、J/K 独立焦点不冲掉多选、搜索 Esc 与移动端状态可见', async ({ page }) => {
    await page.goto('/');

    // 1. 勾选首行复选框后按 J/K 移动焦点，不得冲掉 .row-selected，焦点使用独立 .row-focused
    const firstRow = page.locator('tr[data-task-row]').first();
    const firstCheck = firstRow.locator('input[data-task-check]');
    await firstCheck.check();
    await expect(firstRow).toHaveClass(/row-selected/);

    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await expect(firstRow).toHaveClass(/row-selected/);
    await expect(page.locator('tr[data-task-row].row-focused')).toHaveCount(1);
    await firstCheck.uncheck();

    // 2. 拦截单个任务详情请求制造慢响应：点击行后立即展开 Inspector + 骨架占位 + 标题预填
    let releaseDetail: (() => void) | null = null;
    const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
    await page.route('**/api/tasks/*', async (route) => {
        if (route.request().method() === 'GET' && /\/api\/tasks\/\d+$/.test(route.request().url())) {
            await detailGate;
        }
        await route.continue();
    });

    try {
        await firstRow.locator('.task-name').click();
        await expect(page.locator('#inspector-drawer')).toHaveClass(/open/);
        await expect(firstRow).toHaveClass(/row-active/);
        await expect(page.locator('#inspector-body .inspector-skeleton')).toBeVisible();
        await expect(page.locator('#inspector-title')).not.toHaveText('');

        releaseDetail!();
        await expect(page.locator('#inspector-body .inspector-skeleton')).toHaveCount(0);
        await expect(page.locator('#inspector-tabs button').first()).toBeVisible();
    } finally {
        await page.unroute('**/api/tasks/*');
    }

    // 3. 搜索框按 Esc 清空搜索词但不得误关已打开的 Inspector
    const searchInput = page.locator('#task-search-input');
    await searchInput.focus();
    await searchInput.fill('no-such-task-keyword-xyz');
    await expect(page.locator('.empty-actions a.btn')).toBeVisible({ timeout: 5_000 });
    await searchInput.focus();
    await page.keyboard.press('Escape');
    await expect(searchInput).toHaveValue('');
    await expect(page.locator('#inspector-drawer')).toHaveClass(/open/);
    await expect(page.locator('tr[data-task-row]').first()).toBeVisible({ timeout: 5_000 });

    // 再次 Esc 失焦，再按 Esc 关闭 Inspector
    await searchInput.focus();
    await page.keyboard.press('Escape');
    await expect(searchInput).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('#inspector-drawer')).not.toHaveClass(/open/);

    // 4. 桌面端不重复展示移动端内联状态徽章，移动端视口隐藏桌面快捷键提示并内联状态徽章
    await expect(page.locator('.mobile-status-badge').first()).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('.kbd-hint')).toBeHidden();
    await expect(page.locator('.mobile-status-badge').first()).toBeVisible();
});
