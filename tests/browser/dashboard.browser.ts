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

test('Templates 页 Enabled/Disabled 筛选芯片与服务端搜索正常工作', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto('/templates');
    await expect(page.locator('tr[data-template-row]')).toHaveCount(2);

    // KPI 芯片展示全局计数：All=2、Enabled=1、Disabled=1
    const chips = page.locator('.kpi-strip .kpi-pill');
    await expect(chips).toHaveCount(3);
    await expect(chips.nth(0)).toContainText('All');
    await expect(chips.nth(0).locator('.kpi-count')).toHaveText('2');
    await expect(chips.nth(1)).toContainText('Enabled');
    await expect(chips.nth(1).locator('.kpi-count')).toHaveText('1');
    await expect(chips.nth(2)).toContainText('Disabled');
    await expect(chips.nth(2).locator('.kpi-count')).toHaveText('1');

    // 点击 Enabled 芯片走服务端筛选，URL 携带 status 且芯片高亮
    await chips.nth(1).click();
    await expect(page).toHaveURL(/\/templates\?status=enabled/);
    await expect(chips.nth(1)).toHaveClass(/active/);
    await expect(page.locator('tr[data-template-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-template-row]')).toContainText('Nightly regression sweep');

    // 点击 Disabled 芯片只看已禁用模板
    await chips.nth(2).click();
    await expect(page).toHaveURL(/\/templates\?status=disabled/);
    await expect(page.locator('tr[data-template-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-template-row]')).toContainText('Weekly archive cleanup');
    await expect(page.locator('tr[data-template-row] .badge')).toHaveText('Disabled');

    // 回到 All 清除状态筛选
    await chips.nth(0).click();
    await expect(page).toHaveURL(/\/templates$/);
    await expect(page.locator('tr[data-template-row]')).toHaveCount(2);

    // `/` 快捷键在本页同样聚焦搜索框
    await page.keyboard.press('/');
    await expect(page.locator('#task-search-input')).toBeFocused();

    // 输入搜索词：客户端防抖后软刷新，必须停留在 /templates（不回跳 Tasks 页）
    await page.locator('#task-search-input').fill('archive');
    await expect(page).toHaveURL(/\/templates\?search=archive/);
    await expect(page.locator('tr[data-template-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-template-row]')).toContainText('Weekly archive cleanup');
    await expect(page.locator('.scope-tag')).toContainText('archive');

    // 搜索词命中 prompt 字段（服务端 LIKE，大小写不敏感）
    await page.locator('#task-search-input').fill('regression suite');
    await expect(page.locator('tr[data-template-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-template-row]')).toContainText('Nightly regression sweep');

    // 无匹配时展示专属空状态而非"暂无定时任务"
    await page.locator('#task-search-input').fill('zzz-no-match');
    await expect(page.locator('.empty-state')).toContainText('No matching schedules');
    await expect(page.locator('tr[data-template-row]')).toHaveCount(0);

    // 点击作用域徽章上的 × 清除搜索词
    await page.locator('.scope-tag a').click();
    await expect(page).toHaveURL(/\/templates$/);
    await expect(page.locator('tr[data-template-row]')).toHaveCount(2);

    expect(pageErrors).toEqual([]);
});

test('Runs 页状态筛选芯片与服务端搜索（任务名/模型/会话 ID）正常工作', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto('/runs');
    await expect(page.locator('tr[data-run-row]')).toHaveCount(2);

    // KPI 芯片：All 带全局计数，状态芯片（Running/Done/Failed）按上游设计不带计数徽章
    const chips = page.locator('.kpi-strip .kpi-pill');
    await expect(chips).toHaveCount(4);
    await expect(chips.nth(0)).toContainText('All');
    await expect(chips.nth(0).locator('.kpi-count')).toHaveText('2');
    await expect(chips.nth(1)).toContainText('Running');
    await expect(chips.nth(2)).toContainText('Done');
    await expect(chips.nth(3)).toContainText('Failed');

    // 点击 Failed 芯片走服务端筛选
    await chips.nth(3).click();
    await expect(page).toHaveURL(/\/runs\?status=failed/);
    await expect(chips.nth(3)).toHaveClass(/active/);
    await expect(page.locator('tr[data-run-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-run-row]')).toContainText('Deploy staging preview');

    // 回到 All 清除状态筛选
    await chips.nth(0).click();
    await expect(page).toHaveURL(/\/runs$/);
    await expect(page.locator('tr[data-run-row]')).toHaveCount(2);

    // 按任务名搜索
    await page.locator('#task-search-input').fill('Resumable');
    await expect(page).toHaveURL(/\/runs\?search=Resumable/);
    await expect(page.locator('tr[data-run-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-run-row]')).toContainText('Resumable run');

    // 按模型搜索（anthropic/claude-sonnet-4 → failed run）
    await page.locator('#task-search-input').fill('sonnet');
    await expect(page.locator('tr[data-run-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-run-row]')).toContainText('Deploy staging preview');

    // 按会话 ID 搜索（UI 展示掩码，检索命中原始 sessionId）
    await page.locator('#task-search-input').fill('ses_browserSeed1');
    await expect(page.locator('tr[data-run-row]')).toHaveCount(1);
    await expect(page.locator('tr[data-run-row]')).toContainText('Resumable run');

    // 无匹配时展示专属空状态
    await page.locator('#task-search-input').fill('zzz-no-match');
    await expect(page.locator('.empty-state')).toContainText('No matching runs');
    await expect(page.locator('tr[data-run-row]')).toHaveCount(0);

    expect(pageErrors).toEqual([]);
});
