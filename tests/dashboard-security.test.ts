import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { eq } from 'drizzle-orm';
import { setupTestDb } from './helpers/mock-db';
import dashboardServer, {
    dashboardApp,
    isSafeDashboardRestartTarget,
    presentRunLog,
    resolveDashboardConfigState,
} from '../src/web/index';
import { resolveEditedRunAt } from '../src/web/ui';
import { TaskService } from '../src/core/services/task.service';
import { TaskRunService } from '../src/core/services/task-run.service';
import { TaskTemplateService } from '../src/core/services/task-template.service';
import {
    initializeGatewayHealth,
    markGatewayFailure,
    markGatewaySuccess,
    resetGatewayHealth,
} from '../src/gateway/health';
import { clearDashboardGatewayDiagnosticCache } from '../src/web/gateway-diagnostic';
import { gatewayEvents } from '../src/gateway/events';
import { APP_JS } from '../src/web/assets/client';
import { APP_CSS } from '../src/web/assets/styles';

describe('Dashboard 安全边界', () => {
    let testDb: ReturnType<typeof setupTestDb>;
    const maintenanceBackups: string[] = [];

    beforeEach(() => {
        testDb = setupTestDb();
        resetGatewayHealth();
        clearDashboardGatewayDiagnosticCache();
    });

    test('独立 Dashboard 默认只监听回环地址', () => {
        expect(dashboardServer.hostname).toBe('127.0.0.1');
    });

    test('Dashboard 支持中英文协商、显式切换和持久化主题控件', async () => {
        const chinese = await (await dashboardApp.request('http://localhost/')).text();
        expect(chinese).toContain('<html lang="zh-CN">');
        expect(chinese).toContain('任务队列');
        expect(chinese).toContain('id="theme-select"');
        expect(chinese).toContain('value="system"');
        expect(chinese).toContain('value="light"');
        expect(chinese).toContain('value="dark"');
        expect(chinese).toContain("localStorage.getItem('supertask-theme')");
        expect(chinese).toContain('class="skip-link"');
        expect(chinese).toContain('name="viewport"');

        const englishCookie = await (await dashboardApp.request('http://localhost/', {
            headers: { Cookie: 'supertask_locale=en' },
        })).text();
        expect(englishCookie).toContain('<html lang="en">');
        expect(englishCookie).toContain('Task queue');
        expect(englishCookie).toContain('<span class="nav-label">System</span>');

        const englishHeader = await (await dashboardApp.request('http://localhost/templates', {
            headers: { 'Accept-Language': 'en-US,en;q=0.9' },
        })).text();
        expect(englishHeader).toContain('<html lang="en">');
        expect(englishHeader).toContain('Scheduled tasks');

        const queryOverride = await (await dashboardApp.request('http://localhost/runs?lang=zh-CN', {
            headers: { Cookie: 'supertask_locale=en' },
        })).text();
        expect(queryOverride).toContain('<html lang="zh-CN">');
        expect(queryOverride).toContain('执行记录');
    });

    test('任务首页按项目汇总，并可从网页创建带模型和优先级的普通任务', async () => {
        const createdResponse = await dashboardApp.request('http://localhost/api/tasks', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '网页普通任务',
                cwd: process.cwd(),
                agent: 'build',
                model: 'openai/gpt-5',
                variant: 'high',
                prompt: '执行真实项目检查',
                category: 'review',
                batchId: 'project-review',
                importance: 5,
                urgency: 4,
                maxRetries: 2,
                retryBackoff: '10s',
                timeout: '15min',
            }),
        });
        expect(createdResponse.status).toBe(201);
        const createdBody = await createdResponse.json() as { task: { id: number } };
        expect(await TaskService.getById(createdBody.task.id)).toMatchObject({
            cwd: process.cwd(),
            model: 'openai/gpt-5',
            variant: 'high',
            importance: 5,
            urgency: 4,
            retryBackoffMs: 10_000,
            timeoutMs: 900_000,
        });

        const updatedResponse = await dashboardApp.request(
            `http://localhost/api/tasks/${createdBody.task.id}`,
            {
                method: 'PUT',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: '网页普通任务（已编辑）',
                    cwd: process.cwd(),
                    agent: 'review',
                    model: 'anthropic/claude-sonnet-4',
                    variant: 'thinking',
                    prompt: '使用修改后的模型和优先级',
                    category: 'review',
                    batchId: '',
                    importance: 2,
                    urgency: 5,
                    maxRetries: 1,
                    retryBackoff: '20s',
                    timeout: '',
                }),
            },
        );
        expect(updatedResponse.status).toBe(200);
        expect(await TaskService.getById(createdBody.task.id)).toMatchObject({
            model: 'anthropic/claude-sonnet-4', variant: 'thinking', prompt: '使用修改后的模型和优先级',
            importance: 2, urgency: 5, batchId: null, maxRetries: 1,
            retryBackoffMs: 20_000, timeoutMs: null, cwd: process.cwd(),
        });

        const omittedVariantResponse = await dashboardApp.request(
            `http://localhost/api/tasks/${createdBody.task.id}`,
            {
                method: 'PUT',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: '网页普通任务（兼容旧客户端）',
                    cwd: process.cwd(),
                    agent: 'review',
                    model: 'anthropic/claude-sonnet-4',
                    prompt: '未提交 variant 字段',
                    category: 'review',
                    batchId: '',
                    importance: 2,
                    urgency: 5,
                    maxRetries: 1,
                    retryBackoff: '20s',
                    timeout: '',
                }),
            },
        );
        expect(omittedVariantResponse.status).toBe(200);
        expect((await TaskService.getById(createdBody.task.id))?.variant).toBe('thinking');

        const otherProject = await TaskService.add({
            name: '另一个项目运行中', agent: 'build', prompt: '运行', cwd: '/tmp',
        });
        await TaskService.start(otherProject.id);

        const html = await (await dashboardApp.request('http://localhost/')).text();
        const js = await (await dashboardApp.request('http://localhost/assets/app.js')).text();
        expect(html).toContain('id="sidebar-projects"');
        expect(html).toContain('id="task-dialog"');
        expect(html).toContain('id="task-project-status"');
        expect(html).toContain('id="task-cwd-picker"');
        expect(html).toContain('id="task-depends-on"');
        expect(html).toContain('id="task-agent" required><option');
        expect(html).toContain('id="task-model-provider"');
        expect(html).toContain('id="task-model" required');
        expect(html).toContain('id="task-variant" onchange="handleVariantChange(\'task\')" disabled');
        expect(html).toContain('默认模型');
        expect(html).toContain('id="task-timeout-preset"');
        expect(html).toContain('默认超时');
        expect(html).not.toContain('id="task-timeout" autocomplete="off"');
        expect(html).toContain(`openTaskEditor(${createdBody.task.id})`);
        expect(js).toContain("fetch('/api/opencode/catalog?cwd='");
        expect(js).toContain('function updateTaskProjectStatus()');
        expect(js).toContain("taskField('cwd').readOnly = true");
        expect(js).toContain('catalogCache[cwd]');
        expect(html).toContain(encodeURIComponent(process.cwd()));
        const projectDataMatch = html.match(/<script type="application\/json" id="task-project-data">([^<]+)<\/script>/);
        expect(projectDataMatch).not.toBeNull();
        const projectData = JSON.parse(projectDataMatch![1]) as Record<string, {
            total: number;
            pending: number;
            running: number;
            failed: number;
        }>;
        expect(projectData[process.cwd()]).toMatchObject({ pending: 1, running: 0, failed: 0 });
        expect(projectData['/tmp']).toMatchObject({ pending: 0, running: 1, failed: 0 });
        expect(js).toContain("encodeURIComponent(data.task.cwd || '')");

        const invalidDirectory = await dashboardApp.request('http://localhost/api/tasks', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '错误目录', cwd: `${process.cwd()}/package.json`, agent: 'build', prompt: '不会入队',
            }),
        });
        expect(invalidDirectory.status).toBe(400);
        expect((await invalidDirectory.json() as { error: string }).error).toContain('不是目录');

        const runningEdit = await dashboardApp.request(
            `http://localhost/api/tasks/${otherProject.id}`,
            {
                method: 'PUT',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    name: '不能修改', cwd: '/tmp', agent: 'build', model: 'default',
                    variant: '',
                    prompt: '运行中', importance: 3, urgency: 3, maxRetries: 3,
                    retryBackoff: '30s', timeout: '',
                }),
            },
        );
        expect(runningEdit.status).toBe(409);

        const directories = await dashboardApp.request(
            `http://localhost/api/filesystem/directories?path=${encodeURIComponent(process.cwd())}`,
        );
        expect(directories.status).toBe(200);
        expect(await directories.json()).toMatchObject({ path: process.cwd() });
    });

    test('项目视图覆盖数百任务规模，并为旧版无目录任务提供未分组入口', async () => {
        const inserted = await testDb.db.insert(testDb.schema.tasks).values([
            ...Array.from({ length: 101 }, (_, index) => ({
                name: `项目任务 ${index}`,
                agent: 'build',
                prompt: '检查项目',
                cwd: `/tmp/supertask-project-${index}`,
            })),
            { name: '旧版未分组', agent: 'build', prompt: '兼容旧数据', cwd: null },
        ]).returning();
        const legacyTask = inserted.find((task) => task.cwd === null);
        if (!legacyTask) throw new Error('未创建旧版无目录任务');

        const html = await (await dashboardApp.request('http://localhost/')).text();
        const projectDataMatch = html.match(/<script type="application\/json" id="task-project-data">([^<]+)<\/script>/);
        expect(projectDataMatch).not.toBeNull();
        const projectData = JSON.parse(projectDataMatch![1]) as Record<string, unknown>;
        expect(Object.keys(projectData)).toHaveLength(101);
        expect(projectData['/tmp/supertask-project-0']).toBeDefined();
        expect(html).toContain('未分组');
        expect(html).toContain('__supertask_legacy__');

        const legacyHtml = await (await dashboardApp.request(
            'http://localhost/?cwd=__supertask_legacy__',
        )).text();
        expect(legacyHtml).toContain('旧版未分组');
        expect(legacyHtml).not.toContain('项目任务 100');
        expect(legacyHtml).not.toContain(`openTaskEditor(${legacyTask.id})`);
        expect(legacyHtml).toContain(`data-menu-task-id="${legacyTask.id}" data-menu-acts="cancel,delete"`);
    });

    test('运行中视图包含已取消但进程尚未退出的任务，并明确提示占用并发', async () => {
        const task = await TaskService.add({
            name: '正在停止的网页任务',
            agent: 'build',
            prompt: '等待进程树退出',
            cwd: process.cwd(),
        });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await TaskService.cancel(task.id);

        const url = `http://localhost/?status=running&cwd=${encodeURIComponent(process.cwd())}`;
        const activeHtml = await (await dashboardApp.request(url)).text();
        expect(activeHtml).toContain('正在停止的网页任务');
        expect(activeHtml).toContain('进程退出中');
        expect(activeHtml).toContain('<span>运行中</span><span class="kpi-count">1</span>');
        expect(activeHtml).not.toContain('class="pagination"');

        await TaskRunService.fail(run.id, '进程树已退出');
        const stoppedHtml = await (await dashboardApp.request(url)).text();
        expect(stoppedHtml).not.toContain('正在停止的网页任务');
        expect(stoppedHtml).toContain('<span>运行中</span><span class="kpi-count">0</span>');
        expect(stoppedHtml).toContain('暂无任务');
    });

    test('定时任务页面可创建和编辑完整执行配置', async () => {
        const html = await (await dashboardApp.request('http://localhost/templates')).text();
        const js = await (await dashboardApp.request('http://localhost/assets/app.js')).text();
        expect(html).toContain('定时任务');
        expect(html).toContain('新建定时');
        expect(html).toContain('id="template-dialog"');
        expect(html).toContain('id="template-model"');
        expect(html).toContain('id="template-variant" onchange="handleVariantChange(\'template\')" disabled');
        expect(html).toContain('id="template-interval-preset"');
        expect(html).toContain('每 1 小时');
        expect(html).toContain('id="template-cwd"');
        expect(html).toContain("openDirectoryPicker('template-cwd')");
        expect(html).toContain('id="template-prompt"');
        expect(html).toContain('type="datetime-local" step="0.001"');
        expect(js).toContain('toISOString().slice(0, 23)');
        expect(js).toContain('resolveEditedRunAt(');
        expect(js).toContain('status.pid !== data.previousPid && status.managed && status.ready && !status.restartRequired');
        expect(js).toContain('if (restartAfterSave && !await confirmGatewayRestart(runningCount || 0)) return');
        expect(html).not.toContain('supertask template add');
        expect(html).not.toContain('opencode models --verbose');
        expect(html).not.toContain('opencode agent list');

        const input = {
            name: '网页定时任务',
            cwd: process.cwd(),
            agent: 'build',
            model: 'openai/gpt-5',
            variant: 'high',
            prompt: '检查项目并生成报告',
            scheduleType: 'recurring',
            cronExpr: '',
            interval: '5min',
            runAt: null,
            category: 'maintenance',
            batchId: 'daily',
            importance: 4,
            urgency: 2,
            maxInstances: 2,
            maxRetries: 5,
            retryBackoff: '10s',
            timeout: '15min',
        };
        const createdResponse = await dashboardApp.request('http://localhost/api/templates', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
        });
        expect(createdResponse.status).toBe(201);
        const createdBody = await createdResponse.json() as { template: { id: number } };
        const created = await TaskTemplateService.getById(createdBody.template.id);
        expect(created).toMatchObject({
            model: 'openai/gpt-5',
            variant: 'high',
            prompt: '检查项目并生成报告',
            cwd: process.cwd(),
            intervalMs: 300_000,
            retryBackoffMs: 10_000,
            timeoutMs: 900_000,
        });

        const updatedResponse = await dashboardApp.request(
            `http://localhost/api/templates/${createdBody.template.id}`,
            {
                method: 'PUT',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...input,
                    model: 'anthropic/claude-sonnet-4',
                    variant: 'thinking',
                    prompt: '使用更新后的提示词',
                    scheduleType: 'cron',
                    cronExpr: '0 8 * * *',
                    interval: '',
                }),
            },
        );
        expect(updatedResponse.status).toBe(200);
        const updated = await TaskTemplateService.getById(createdBody.template.id);
        expect(updated).toMatchObject({
            model: 'anthropic/claude-sonnet-4',
            variant: 'thinking',
            prompt: '使用更新后的提示词',
            scheduleType: 'cron',
            cronExpr: '0 8 * * *',
            intervalMs: null,
        });

        const invalid = await dashboardApp.request('http://localhost/api/templates', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...input, prompt: '' }),
        });
        expect(invalid.status).toBe(400);

        const invalidVariant = await dashboardApp.request('http://localhost/api/templates', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...input, variant: 123 }),
        });
        expect(invalidVariant.status).toBe(400);

        for (const interval of ['1', '+1', '0x1', '1e3']) {
            const unitlessInterval = await dashboardApp.request('http://localhost/api/templates', {
                method: 'POST',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...input, interval }),
            });
            expect(unitlessInterval.status).toBe(400);
            expect((await unitlessInterval.json() as { error: string }).error).toContain('必须带时间单位');
        }
    });

    test('立即运行无视模板最大实例限制并持续加入任务队列', async () => {
        const template = await TaskTemplateService.create({
            name: '网页手动入队',
            agent: 'build',
            prompt: '立即执行',
            scheduleType: 'recurring',
            intervalMs: 60_000,
            maxInstances: 1,
        });

        const first = await dashboardApp.request(
            `http://localhost/api/templates/${template.id}/trigger`,
            { method: 'POST', headers: { Origin: 'http://localhost' } },
        );
        const second = await dashboardApp.request(
            `http://localhost/api/templates/${template.id}/trigger`,
            { method: 'POST', headers: { Origin: 'http://localhost' } },
        );

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        const firstBody = await first.json() as { taskId: number };
        const secondBody = await second.json() as { taskId: number };
        expect(secondBody.taskId).not.toBe(firstBody.taskId);
        expect(await TaskService.getById(firstBody.taskId)).toMatchObject({
            status: 'pending',
            templateId: template.id,
        });
        expect(await TaskService.getById(secondBody.taskId)).toMatchObject({
            status: 'pending',
            templateId: template.id,
        });
    });

    test('一次性任务只编辑提示词时保留 DST 重叠时刻的原始时间戳', () => {
        const originalEpoch = Date.parse('2026-11-01T06:30:00.123Z');
        const repeatedLocalTime = '2026-11-01T01:30:00.123';
        expect(resolveEditedRunAt(
            originalEpoch,
            repeatedLocalTime,
            repeatedLocalTime,
        )).toBe(originalEpoch);
    });

    test('定时任务列表分页覆盖全部记录并纠正越界页', async () => {
        for (let index = 1; index <= 51; index += 1) {
            await TaskTemplateService.create({
                name: `定时任务-${String(index).padStart(3, '0')}`,
                agent: 'build',
                prompt: '测试分页',
                scheduleType: 'cron',
                cronExpr: '0 9 * * *',
            });
        }

        const firstPage = await (await dashboardApp.request('http://localhost/templates')).text();
        const secondPage = await (await dashboardApp.request('http://localhost/templates?page=2')).text();
        expect(firstPage).toContain('定时任务-051');
        expect(firstPage).not.toContain('定时任务-001');
        expect(secondPage).toContain('定时任务-001');
        expect(await TaskTemplateService.stats()).toEqual({ total: 51, enabled: 51, disabled: 0 });

        const outOfRange = await dashboardApp.request('http://localhost/templates?page=99');
        expect(outOfRange.status).toBe(302);
        expect(outOfRange.headers.get('Location')).toBe('/templates?page=2');
    });

    test('浏览器跨站或同主机其他端口发起的 API GET 被拒绝，不会启动 OpenCode', async () => {
        const marker = mkdtempSync(join(tmpdir(), 'supertask-csrf-'));
        const executable = join(marker, 'opencode');
        const invoked = join(marker, 'invoked');
        writeFileSync(executable, `#!/bin/sh\ntouch ${JSON.stringify(invoked)}\necho 1.18.32\n`, { mode: 0o755 });
        const previous = process.env.SUPERTASK_OPENCODE_BIN;
        process.env.SUPERTASK_OPENCODE_BIN = executable;
        try {
            for (const site of ['cross-site', 'same-site']) {
                const response = await dashboardApp.request(
                    `http://localhost/api/opencode/catalog?cwd=${encodeURIComponent(marker)}`,
                    { headers: { 'Sec-Fetch-Site': site } },
                );
                expect(response.status).toBe(403);
            }
            expect(existsSync(invoked)).toBe(false);
            const sameOrigin = await dashboardApp.request('http://localhost/api/runs/1', {
                headers: { 'Sec-Fetch-Site': 'same-origin' },
            });
            expect(sameOrigin.status).not.toBe(403);
        } finally {
            if (previous === undefined) delete process.env.SUPERTASK_OPENCODE_BIN;
            else process.env.SUPERTASK_OPENCODE_BIN = previous;
            rmSync(marker, { recursive: true, force: true });
        }
    });

    test('任务页和执行记录页可安全复制 OpenCode 会话命令', async () => {
        const task = await TaskService.add({ name: '可继续会话', agent: 'build', prompt: '继续测试' });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await TaskRunService.updateSessionId(run.id, 'ses_abc123XYZ');
        await TaskRunService.done(run.id, 'ok');
        await TaskService.done(task.id, 'ok');

        const tasksHtml = await (await dashboardApp.request('http://localhost/')).text();
        const runsHtml = await (await dashboardApp.request('http://localhost/runs')).text();
        expect(tasksHtml).toContain(`copySessionCommand(${run.id})`);
        expect(runsHtml).toContain(`copySessionCommand(${run.id})`);
        expect(runsHtml).toContain('abc***XYZ');
        expect(tasksHtml).not.toContain('ses_abc123XYZ');
        expect(runsHtml).not.toContain('ses_abc123XYZ');
        expect(runsHtml).toContain(`id="log-${run.id}" class="run-log-row" hidden`);
        expect(runsHtml.indexOf(`id="log-${run.id}"`)).toBeLessThan(runsHtml.indexOf('</tbody>'));

        const commandResponse = await dashboardApp.request(
            `http://localhost/api/runs/${run.id}/session-command`,
        );
        expect(commandResponse.status).toBe(200);
        expect(await commandResponse.json()).toEqual({
            command: 'opencode --session ses_abc123XYZ',
        });
    });

    test('会话命令回到执行目录并复用该次执行的 OpenCode 可执行文件', async () => {
        const cwd = mkdtempSync(join(tmpdir(), 'supertask session '));
        try {
            const task = await TaskService.add({ name: '版本会话', agent: 'build', prompt: 'p', cwd });
            await TaskService.start(task.id);
            const recorded = await TaskRunService.create({ taskId: task.id, status: 'running' });
            await TaskRunService.updateSessionId(recorded.id, 'ses_recorded1');
            await TaskRunService.done(recorded.id, [
                JSON.stringify({
                    type: 'supertask_command',
                    executable: '/opt/Open Code/v1/opencode',
                    args: ['run', '--agent', 'build', '--format', 'json', 'p'],
                    cwd,
                }),
                JSON.stringify({ type: 'text', sessionID: 'ses_recorded1', part: { type: 'text', text: 'ok' } }),
            ].join('\n'));
            const legacy = await TaskRunService.create({ taskId: task.id, status: 'running' });
            await TaskRunService.updateSessionId(legacy.id, 'ses_legacy1');

            const commandFor = async (id: number) => (await (await dashboardApp.request(
                `http://localhost/api/runs/${id}/session-command`,
            )).json() as { command: string }).command;

            expect(await commandFor(recorded.id)).toBe(
                `cd '${cwd}' && '/opt/Open Code/v1/opencode' --session ses_recorded1`,
            );
            expect(await commandFor(legacy.id)).toBe(`cd '${cwd}' && opencode --session ses_legacy1`);
        } finally {
            rmSync(cwd, { recursive: true, force: true });
        }
    });

    test('详情默认展示语义化字段，原始 JSON 收进二级入口', async () => {
        const task = await TaskService.add({ name: '人类详情', agent: 'build', prompt: '测试详情' });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await TaskService.completeRun(task.id, run.id, JSON.stringify({
            type: 'text', part: { type: 'text', text: '人类可读结果' },
        }));
        const detail = await (await dashboardApp.request(`http://localhost/api/tasks/${task.id}`)).json() as {
            _resultPresentation: { text: string };
        };
        const html = await (await dashboardApp.request('http://localhost/')).text();
        const js = await (await dashboardApp.request('http://localhost/assets/app.js')).text();
        expect(detail._resultPresentation.text).toBe('人类可读结果');
        expect(() => new Function(js)).not.toThrow();
        expect(html).toContain('id="inspector-drawer"');
        expect(html).toContain('id="inspector-body"');
        expect(js).toContain('detail-raw');
        expect(js).toContain('buildLogPresentationDom');
        expect(html).not.toContain('<pre id="detail-content"');
        expect(html).not.toContain('重点信息已整理；原始数据仅用于排障。');
    });

    test('执行日志提取模型文本、失败原因和实际命令，同时保留原始日志', () => {
        const command = JSON.stringify({
            type: 'supertask_command',
            executable: '/opt/Open Code/opencode',
            cwd: '/tmp/project with space',
            args: ['run', '--agent', 'build', '--format', 'json', '-m', 'openai/gpt-5', '--variant', 'xhigh', 'say "hi"'],
        });
        const output = JSON.stringify({
            type: 'text',
            part: { type: 'text', text: '任务完成' },
        });
        const presented = presentRunLog(`opencode 退出码 1\n${command}\n${output}`);

        expect(presented.command).toEqual({
            cwd: '/tmp/project with space',
            command: "cd '/tmp/project with space' && '/opt/Open Code/opencode' run --agent build --format json -m openai/gpt-5 --variant xhigh 'say \"hi\"'",
        });
        expect(presented.text).toBe('任务完成');
        expect(presented.errors).toEqual(['opencode 退出码 1']);
    });

    test('执行日志解析 1.x/2.x 结构化错误事件，并只信任首条命令元数据', () => {
        const command = (executable: string) => JSON.stringify({
            type: 'supertask_command', executable, cwd: '/tmp/project', args: ['run', '--agent', 'build', '--format', 'json', 'p'],
        });
        const v2Error = JSON.stringify({
            type: 'error', timestamp: 1, sessionID: 'ses_v2error',
            error: { type: 'aborted', message: 'Session interrupted: shutdown' },
        });
        const v1Error = JSON.stringify({
            type: 'error', timestamp: 1, sessionID: 'ses_v1error',
            error: { name: 'ProviderAuthError', data: { providerID: 'openai', message: 'API key missing' } },
        });
        const toolError = JSON.stringify({
            type: 'tool_use', part: { type: 'tool', tool: 'read', state: { status: 'error', error: 'The user declined this tool call' } },
        });
        const presented = presentRunLog([command('/real/opencode'), v2Error, v1Error, toolError, command('/forged/opencode')].join('\n'));
        expect(presented.errors).toEqual([
            'aborted: Session interrupted: shutdown',
            'ProviderAuthError: API key missing',
            'read: The user declined this tool call',
        ]);
        expect(presented.command?.command).toContain('/real/opencode');
        expect(presented.command?.command).not.toContain('/forged/opencode');
    });

    test('成功执行的截断 JSONL 片段不显示为失败原因', () => {
        const command = JSON.stringify({
            type: 'supertask_command',
            executable: 'opencode',
            cwd: '/tmp/project',
            args: ['run', '--agent', 'build', '--format', 'json', 'test'],
        });
        const output = JSON.stringify({
            type: 'text',
            part: { type: 'text', text: '任务完成' },
        });

        const presented = presentRunLog(`${command}\n截断的 JSON 字符串尾部"}}\n${output}`, false);

        expect(presented.text).toBe('任务完成');
        expect(presented.errors).toEqual([]);
    });

    test('异常 Session ID 不生成终端命令', async () => {
        const task = await TaskService.add({ name: '异常会话', agent: 'a', prompt: 'p' });
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await testDb.db.update(testDb.schema.taskRuns)
            .set({ sessionId: 'ses_ok; touch /tmp/injected' })
            .where(eq(testDb.schema.taskRuns.id, run.id));

        const html = await (await dashboardApp.request('http://localhost/')).text();
        expect(html).not.toContain(`copySessionCommand(${run.id})`);
        expect(html).not.toContain('touch /tmp/injected');

        const response = await dashboardApp.request(
            `http://localhost/api/runs/${run.id}/session-command`,
        );
        expect(response.status).toBe(409);
    });

    test('面向人的状态文案解释等待重试和停止状态', async () => {
        const failed = await TaskService.add({ name: '等待任务', agent: 'a', prompt: 'p' });
        const stopped = await TaskService.add({ name: '停止任务', agent: 'a', prompt: 'p' });
        await TaskService.start(failed.id);
        const failedRun = await TaskRunService.create({ taskId: failed.id, status: 'running' });
        await TaskRunService.fail(failedRun.id, '本次执行失败');
        await TaskService.fail(failed.id, '等待自动重试');
        await testDb.db.update(testDb.schema.tasks).set({ status: 'dead_letter' })
            .where(eq(testDb.schema.tasks.id, stopped.id));

        const html = await (await dashboardApp.request('http://localhost/')).text();
        const runsHtml = await (await dashboardApp.request('http://localhost/runs')).text();
        expect(html).toContain('等待重试');
        expect(html).toContain('已停止');
        expect(html).not.toContain('>死信<');
        expect(runsHtml).toContain('<span class="badge rb-failed">失败</span>');
    });

    test('Dashboard 使用自定义确认对话框，清库仍要求输入 CLEAR', async () => {
        const html = await (await dashboardApp.request('http://localhost/system')).text();
        expect(html).toContain('id="confirm-dialog"');
        expect(html).toContain('id="danger-dialog"');
        expect(html).toContain('id="danger-confirmation"');
        expect(html).toContain("this.value!=='CLEAR'");
        expect(html).not.toContain("confirm('");
        expect(html).not.toContain("alert('");
    });

    test('网页重启只接受 PID、ready 锁和运行作用域全部匹配的 PM2 进程', () => {
        const scope = {
            cwd: '/tmp/project',
            databasePath: '/tmp/tasks.db',
            configPath: '/tmp/config.json',
            opencodePath: '/usr/local/bin/opencode',
            home: '/tmp/home',
            pm2Home: '/tmp/pm2',
            managementLockPath: '/tmp/pm2/manage.sqlite',
        };
        const diagnostic = {
            pm2Installed: true,
            processFound: true,
            status: 'online',
            pid: 42,
            ready: true,
            runningVersion: '1.0.0',
            gatewayEntry: '/tmp/project/dist/gateway/index.js',
            gatewayPackageVersion: '1.0.0',
            logRotationInstalled: true,
            startupConfigured: true,
            currentScope: scope,
            gatewayScope: scope,
            scopeMatches: true,
            gatewayOpenCode: null,
        };

        expect(isSafeDashboardRestartTarget(diagnostic, 42)).toBe(true);
        expect(isSafeDashboardRestartTarget({ ...diagnostic, pid: 43 }, 42)).toBe(false);
        expect(isSafeDashboardRestartTarget({ ...diagnostic, ready: false }, 42)).toBe(false);
        expect(isSafeDashboardRestartTarget({ ...diagnostic, scopeMatches: false }, 42)).toBe(false);
        expect(isSafeDashboardRestartTarget({ ...diagnostic, status: 'stopped' }, 42)).toBe(false);

        expect(resolveDashboardConfigState(true, true, false)).toBe('manual');
        expect(resolveDashboardConfigState(true, true, true)).toBe('pending');
        expect(resolveDashboardConfigState(true, false, false)).toBe('applied');
        expect(resolveDashboardConfigState(false, true, false)).toBe('foreground');
    });

    afterEach(() => {
        for (const path of maintenanceBackups.splice(0)) {
            rmSync(path, { force: true });
        }
    });

    test('拒绝跨站写请求，但允许同源 Dashboard 请求', async () => {
        const task = await TaskService.add({ name: '待删除任务', agent: 'a', prompt: 'p' });

        const blocked = await dashboardApp.request(`http://localhost/api/tasks/${task.id}`, {
            method: 'DELETE',
            headers: { Origin: 'https://evil.example' },
        });
        expect(blocked.status).toBe(403);
        expect(blocked.headers.get('X-Frame-Options')).toBe('DENY');
        expect(await TaskService.getById(task.id)).not.toBeNull();

        const allowed = await dashboardApp.request(`http://localhost/api/tasks/${task.id}`, {
            method: 'DELETE',
            headers: { Origin: 'http://localhost' },
        });
        expect(allowed.status).toBe(200);
        expect(await TaskService.getById(task.id)).toBeNull();
    });

    test('拒绝非回环 Host 的读取请求', async () => {
        const blocked = await dashboardApp.request('http://evil.example/api/filesystem/directories');
        expect(blocked.status).toBe(421);
        expect(await blocked.json()).toEqual({ error: 'invalid dashboard host' });

        const conflicting = await dashboardApp.request('http://localhost/api/filesystem/directories', {
            headers: { Host: 'evil.example' },
        });
        expect(conflicting.status).toBe(421);

        for (const malformedHost of [
            'evil.example@localhost',
            'localhost/evil.example',
            'localhost#evil.example',
            'local%68ost',
            'localhost:99999',
            'localhost, evil.example',
        ]) {
            const malformed = await dashboardApp.request('http://localhost/api/tasks/99999', {
                headers: { Host: malformedHost },
            });
            expect(malformed.status).toBe(421);
        }

        for (const host of ['localhost', 'localhost:4680', '127.0.0.1', '[::1]']) {
            const requestHost = host.includes(':') && !host.startsWith('[') ? host.split(':')[0] : host;
            const allowed = await dashboardApp.request(`http://${requestHost}/api/tasks/99999`, {
                headers: { Host: host },
            });
            expect(allowed.status).toBe(404);
        }
    });

    test('运行中任务必须先取消，不能从 Dashboard 直接删除', async () => {
        const task = await TaskService.add({ name: '运行中任务', agent: 'a', prompt: 'p' });
        await TaskService.start(task.id);
        await TaskRunService.create({ taskId: task.id, status: 'running' });

        const blocked = await dashboardApp.request(`http://localhost/api/tasks/${task.id}`, {
            method: 'DELETE',
            headers: { Origin: 'http://localhost' },
        });
        expect(blocked.status).toBe(409);
        expect((await blocked.json() as { error: string }).error).toContain('请先取消任务');

        const cancelled = await dashboardApp.request(`http://localhost/api/tasks/${task.id}/cancel`, {
            method: 'POST',
            headers: { Origin: 'http://localhost' },
        });
        expect(cancelled.status).toBe(200);
        expect((await TaskService.getById(task.id))?.status).toBe('cancelled');

        const cancellingHtml = await (await dashboardApp.request('http://localhost/')).text();
        expect(cancellingHtml).not.toContain(`onclick="deleteTask(${task.id})"`);
        const menuTriggerMatch = cancellingHtml.match(
            new RegExp(`<button[^>]*data-menu-task-id="${task.id}"[^>]*>`),
        );
        expect(menuTriggerMatch).not.toBeNull();
        expect(menuTriggerMatch![0]).not.toContain('delete');

        const stillRunning = await dashboardApp.request(`http://localhost/api/tasks/${task.id}`, {
            method: 'DELETE',
            headers: { Origin: 'http://localhost' },
        });
        expect(stillRunning.status).toBe(409);
    });

    test('任务、模板和日志字符串在 HTML 中完整转义', async () => {
        const task = await TaskService.add({
            name: '<img src=x onerror=alert(1)>',
            agent: 'a',
            prompt: 'p',
        });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({
            taskId: task.id,
            variant: '<svg onload=alert(3)>',
            status: 'running',
        });
        await TaskRunService.fail(run.id, '<script>alert("日志")</script> &');

        const tmpl = await TaskTemplateService.create({
            name: '模板',
            agent: 'a',
            prompt: 'p',
            scheduleType: 'cron',
            cronExpr: '0 9 * * *',
        });
        await testDb.db.update(testDb.schema.taskTemplates)
            .set({ cronExpr: '<svg onload=alert(2)>', variant: '<img src=x onerror=alert(4)>' })
            .where(eq(testDb.schema.taskTemplates.id, tmpl.id));

        const runsHtml = await (await dashboardApp.request('http://localhost/runs')).text();
        const templatesHtml = await (await dashboardApp.request('http://localhost/templates')).text();
        expect(runsHtml).not.toContain('<img src=x onerror=alert(1)>');
        expect(runsHtml).not.toContain('<script>alert("日志")</script>');
        expect(runsHtml).not.toContain('<svg onload=alert(3)>');
        expect(runsHtml).toContain('&lt;svg onload=alert(3)&gt;');
        // /runs 首屏不内联大日志，按需通过 /api/runs/:id/log 拉取
        const logRes = await dashboardApp.request(`http://localhost/api/runs/${run.id}/log`);
        expect(logRes.status).toBe(200);
        const logBody = await logRes.json() as { raw: string; presentation: { errors: string[] } };
        expect(logBody.raw).toContain('<script>alert("日志")</script> &');
        expect(logBody.presentation.errors).toContain('<script>alert("日志")</script> &');
        expect(templatesHtml).not.toContain('<svg onload=alert(2)>');
        expect(templatesHtml).toContain('&lt;svg onload=alert(2)&gt;');
        expect(templatesHtml).not.toContain('<img src=x onerror=alert(4)>');
        expect(templatesHtml).toContain('&lt;img src=x onerror=alert(4)&gt;');
    });

    test('非法 ID 和非法配置返回 400', async () => {
        const invalidId = await dashboardApp.request('http://localhost/api/tasks/not-a-number');
        expect(invalidId.status).toBe(400);

        const invalidConfig = await dashboardApp.request('http://localhost/api/config', {
            method: 'PUT',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ worker: { maxConcurrency: 0 } }),
        });
        expect(invalidConfig.status).toBe(400);

        const invalidSection = await dashboardApp.request('http://localhost/api/config', {
            method: 'PUT',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ worker: 5 }),
        });
        expect(invalidSection.status).toBe(400);

        const missingRestartConfirmation = await dashboardApp.request(
            'http://localhost/api/gateway/restart',
            {
                method: 'POST',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            },
        );
        expect(missingRestartConfirmation.status).toBe(400);

        const nullRestartConfirmation = await dashboardApp.request(
            'http://localhost/api/gateway/restart',
            {
                method: 'POST',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: 'null',
            },
        );
        expect(nullRestartConfirmation.status).toBe(400);

        const unmanagedRestart = await dashboardApp.request('http://localhost/api/gateway/restart', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirmation: 'RESTART' }),
        });
        expect(unmanagedRestart.status).toBe(409);

        const gatewayStatus = await dashboardApp.request('http://localhost/api/gateway/status');
        expect(await gatewayStatus.json()).toMatchObject({ managed: false, ready: false });
    });

    test('清空数据库需要服务端确认、拒绝运行中任务并生成可恢复备份', async () => {
        const task = await TaskService.add({ name: '数据库维护任务', agent: 'a', prompt: 'p' });
        await TaskTemplateService.create({
            name: '数据库维护模板',
            agent: 'a',
            prompt: 'p',
            scheduleType: 'cron',
            cronExpr: '0 9 * * *',
        });

        const missingConfirmation = await dashboardApp.request('http://localhost/api/database/clear', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
        });
        expect(missingConfirmation.status).toBe(400);
        expect(await TaskService.getById(task.id)).not.toBeNull();

        await TaskService.start(task.id);
        const running = await dashboardApp.request('http://localhost/api/database/clear', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirmation: 'CLEAR' }),
        });
        expect(running.status).toBe(409);
        expect(await TaskService.getById(task.id)).not.toBeNull();

        await TaskService.done(task.id, '测试完成');
        const now = Date.now();
        testDb.sqlite.exec(`
            CREATE TABLE future_dashboard_state (
                id INTEGER PRIMARY KEY,
                value TEXT
            );
            INSERT INTO future_dashboard_state VALUES (1, 'must-be-cleared');
        `);
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(process.pid, now, now, now);
        const cleared = await dashboardApp.request('http://localhost/api/database/clear', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ confirmation: 'CLEAR' }),
        });
        expect(cleared.status).toBe(200);
        const body = await cleared.json() as {
            success: boolean;
            backupPath: string;
            deleted: { tasks: number; taskRuns: number; taskTemplates: number };
        };
        maintenanceBackups.push(body.backupPath);
        expect(body.success).toBe(true);
        expect(body.deleted.tasks).toBe(1);
        expect(body.deleted.taskTemplates).toBe(1);
        expect(await TaskService.getById(task.id)).toBeNull();
        expect(await TaskTemplateService.list()).toHaveLength(0);
        expect((testDb.sqlite.query('SELECT COUNT(*) AS count FROM future_dashboard_state')
            .get() as { count: number }).count).toBe(0);
        expect((testDb.sqlite.query('SELECT pid FROM gateway_lock WHERE id = 1')
            .get() as { pid: number }).pid).toBe(process.pid);
    });

    test('健康检查同时要求组件活跃和匹配当前进程的 ready 锁', async () => {
        initializeGatewayHealth({
            workerPollIntervalMs: 1000,
            schedulerEnabled: true,
            schedulerCheckIntervalMs: 1000,
            watchdogCheckIntervalMs: 60_000,
            watchdogCleanupIntervalMs: 86_400_000,
        });

        const unhealthy = await dashboardApp.request('http://localhost/health');
        expect(unhealthy.status).toBe(503);

        const now = Date.now();
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(process.pid, now, now, now);

        const healthy = await dashboardApp.request('http://localhost/health');
        expect(healthy.status).toBe(200);
        const body = await healthy.json() as { status: string; lock: { pid: number } };
        expect(body.status).toBe('ok');
        expect(body.lock.pid).toBe(process.pid);
    });

    test('组件连续失败会降级，下一次成功后恢复并保留最近错误', async () => {
        initializeGatewayHealth({
            workerPollIntervalMs: 1000,
            schedulerEnabled: true,
            schedulerCheckIntervalMs: 1000,
            watchdogCheckIntervalMs: 60_000,
            watchdogCleanupIntervalMs: 86_400_000,
        });
        const now = Date.now();
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(process.pid, now, now, now);

        markGatewayFailure('worker', new Error('database busy'));
        const degraded = await dashboardApp.request('http://localhost/health');
        expect(degraded.status).toBe(503);
        const degradedBody = await degraded.json() as {
            components: { worker: { consecutiveFailures: number; lastError: { message: string } } };
        };
        expect(degradedBody.components.worker.consecutiveFailures).toBe(1);
        expect(degradedBody.components.worker.lastError.message).toBe('database busy');

        markGatewaySuccess('worker');
        const recovered = await dashboardApp.request('http://localhost/health');
        expect(recovered.status).toBe(200);
        const recoveredBody = await recovered.json() as {
            components: { worker: { consecutiveFailures: number; lastError: { message: string } } };
        };
        expect(recoveredBody.components.worker.consecutiveFailures).toBe(0);
        expect(recoveredBody.components.worker.lastError.message).toBe('database busy');
    });

    test('清理失败不会被心跳检查成功洗绿', async () => {
        initializeGatewayHealth({
            workerPollIntervalMs: 1000,
            schedulerEnabled: true,
            schedulerCheckIntervalMs: 1000,
            watchdogCheckIntervalMs: 60_000,
            watchdogCleanupIntervalMs: 86_400_000,
        });
        const now = Date.now();
        testDb.sqlite.query(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, ?)',
        ).run(process.pid, now, now, now);

        markGatewayFailure('watchdogCleanup', new Error('cleanup failed'));
        markGatewaySuccess('watchdog');
        const degraded = await dashboardApp.request('http://localhost/health');
        expect(degraded.status).toBe(503);

        markGatewaySuccess('watchdogCleanup');
        const recovered = await dashboardApp.request('http://localhost/health');
        expect(recovered.status).toBe(200);
    });

    test('PUT /api/config 正确迁移 v1 配置、深度合并并拒绝覆盖盘上损坏 JSON', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-cfg-'));
        const cfgPath = join(dir, 'supertask.json');
        const previous = process.env.SUPERTASK_CONFIG_PATH;
        process.env.SUPERTASK_CONFIG_PATH = cfgPath;
        try {
            // 合法 v1 配置：watchdog.cleanupIntervalMs=30000 应迁移为 checkIntervalMs=30000, cleanupIntervalMs=86400000
            writeFileSync(cfgPath, JSON.stringify({
                watchdog: { cleanupIntervalMs: 30_000 },
                dashboard: { enabled: true, port: 4799 },
            }));
            const migratedRes = await dashboardApp.request('http://localhost/api/config', {
                method: 'PUT',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({ worker: { maxConcurrency: 4 } }),
            });
            expect(migratedRes.status).toBe(200);
            const saved = JSON.parse(readFileSync(cfgPath, 'utf-8')) as {
                configVersion: number;
                worker: { maxConcurrency: number };
                watchdog: { checkIntervalMs: number; cleanupIntervalMs: number };
                dashboard: { port: number };
            };
            expect(saved.configVersion).toBe(2);
            expect(saved.worker.maxConcurrency).toBe(4);
            expect(saved.watchdog.checkIntervalMs).toBe(30_000);
            expect(saved.watchdog.cleanupIntervalMs).toBe(86_400_000);
            expect(saved.dashboard.port).toBe(4799);

            // 损坏的 JSON 必须 fail-closed 返回 400 且原文件内容保持不变
            const corrupt = '{ invalid json !!!';
            writeFileSync(cfgPath, corrupt);
            const corruptRes = await dashboardApp.request('http://localhost/api/config', {
                method: 'PUT',
                headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                body: JSON.stringify({ worker: { maxConcurrency: 2 } }),
            });
            expect(corruptRes.status).toBe(400);
            expect(readFileSync(cfgPath, 'utf-8')).toBe(corrupt);
        } finally {
            if (previous === undefined) delete process.env.SUPERTASK_CONFIG_PATH;
            else process.env.SUPERTASK_CONFIG_PATH = previous;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('静态资源路由提供 ETag 与 304 协商缓存', async () => {
        const cssRes = await dashboardApp.request('http://localhost/assets/app.css');
        expect(cssRes.status).toBe(200);
        const etag = cssRes.headers.get('ETag');
        expect(etag).toBeTruthy();

        const notModified = await dashboardApp.request('http://localhost/assets/app.css', {
            headers: { 'If-None-Match': etag! },
        });
        expect(notModified.status).toBe(304);

        const jsRes = await dashboardApp.request('http://localhost/assets/app.js');
        expect(jsRes.status).toBe(200);
        expect(jsRes.headers.get('Content-Type')).toContain('application/javascript');

        for (const locale of ['zh-CN', 'en', 'es'] as const) {
            const i18nRes = await dashboardApp.request(`http://localhost/assets/i18n-${locale}.js`);
            expect(i18nRes.status).toBe(200);
            expect(i18nRes.headers.get('Content-Type')).toContain('application/javascript');
            const i18nEtag = i18nRes.headers.get('ETag');
            expect(i18nEtag).toBeTruthy();
            const i18nBody = await i18nRes.text();
            expect(() => new Function(i18nBody)).not.toThrow();
            expect(i18nBody).toContain('window.__SUPERTASK_I18N__=');

            const hash = i18nEtag!.replace(/"/g, '');
            const immutableRes = await dashboardApp.request(
                `http://localhost/assets/i18n-${locale}.js?v=${hash}`,
            );
            expect(immutableRes.headers.get('Cache-Control')).toContain('immutable');

            const i18n304 = await dashboardApp.request(`http://localhost/assets/i18n-${locale}.js`, {
                headers: { 'If-None-Match': i18nEtag! },
            });
            expect(i18n304.status).toBe(304);
        }

        const esByQuery = await dashboardApp.request('http://localhost/?lang=es');
        expect(esByQuery.status).toBe(200);
        const esHtml = await esByQuery.text();
        expect(esHtml).toContain('<html lang="es">');
        expect(esHtml).toContain('Cola de tareas');
        expect(esHtml).toContain('/assets/i18n-es.js?v=');

        const esByAccept = await dashboardApp.request('http://localhost/', {
            headers: { 'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8' },
        });
        expect(esByAccept.status).toBe(200);
        expect(await esByAccept.text()).toContain('<html lang="es">');

        const esByCookie = await dashboardApp.request('http://localhost/', {
            headers: { Cookie: 'supertask_locale=es' },
        });
        expect(esByCookie.status).toBe(200);
        expect(await esByCookie.text()).toContain('<html lang="es">');
    });

    test('POST /api/internal/wake 支持无 Origin 本机唤醒并拒绝跨站请求', async () => {
        const reasons: string[] = [];
        const unregister = gatewayEvents.registerWakeHandler((reason) => {
            reasons.push(reason ?? '');
        });
        try {
            const wakeRes = await dashboardApp.request('http://localhost/api/internal/wake', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ reason: 'cli-add' }),
            });
            expect(wakeRes.status).toBe(204);
            expect(reasons).toEqual(['cli-add']);

            const crossSite = await dashboardApp.request('http://localhost/api/internal/wake', {
                method: 'POST',
                headers: { Origin: 'https://evil.example' },
            });
            expect(crossSite.status).toBe(403);
        } finally {
            unregister();
        }
    });

    test('SSE /api/events 与 /api/runs/:id/stream 实时推送并正确闭合', async () => {
        const task = await TaskService.add({ name: 'SSE 任务', agent: 'build', prompt: 'run', cwd: process.cwd() });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });

        // 1. 全局事件流
        const controller = new AbortController();
        const eventsRes = await dashboardApp.request('http://localhost/api/events', {
            signal: controller.signal,
        });
        expect(eventsRes.status).toBe(200);
        expect(eventsRes.headers.get('Content-Type')).toContain('text/event-stream');
        const reader = eventsRes.body!.getReader();
        const decoder = new TextDecoder();
        const firstChunk = decoder.decode((await reader.read()).value);
        expect(firstChunk).toContain('event: connected');
        gatewayEvents.emitTaskChanged({ taskId: task.id, reason: 'test-sse' });
        const secondChunk = decoder.decode((await reader.read()).value);
        expect(secondChunk).toContain('event: task:changed');
        expect(secondChunk).toContain('test-sse');
        controller.abort();
        await reader.cancel();

        // 2. 活跃 run 实时流：先缓冲一行，再订阅，再推增量，最后结束自动闭合
        gatewayEvents.emitRunStarted({ runId: run.id, taskId: task.id });
        gatewayEvents.emitRunLog(run.id, task.id, 'stdout', '{"type":"text","part":{"type":"text","text":"line-1"}}');

        const runStreamRes = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream`);
        expect(runStreamRes.status).toBe(200);
        const runReader = runStreamRes.body!.getReader();

        const chunk1 = decoder.decode((await runReader.read()).value);
        expect(chunk1).toContain('event: log');
        expect(chunk1).toContain('line-1');

        gatewayEvents.emitRunLog(run.id, task.id, 'stdout', '{"type":"text","part":{"type":"text","text":"line-2"}}');
        const chunk2 = decoder.decode((await runReader.read()).value);
        expect(chunk2).toContain('line-2');

        await TaskRunService.done(run.id, '{"type":"text","part":{"type":"text","text":"done-text"}}');
        gatewayEvents.emitRunFinished({ runId: run.id, taskId: task.id, status: 'done' });
        let finalText = '';
        while (true) {
            const next = await runReader.read();
            if (next.done) break;
            finalText += decoder.decode(next.value);
        }
        expect(finalText).toContain('event: done');
        expect(finalText).toContain('done-text');

        // 3. 已完成 run 再次连接立即可闭合
        const finishedRes = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream`);
        expect(finishedRes.status).toBe(200);
        const finishedBody = await finishedRes.text();
        expect(finishedBody).toContain('event: snapshot');
        expect(finishedBody).toContain('event: done');
    });

    test('闭环 REST 接口支持克隆、批量重试/取消/删除、依赖创建、服务端搜索与概览', async () => {
        const parent = await TaskService.add({
            name: '前置任务 Alpha',
            agent: 'build',
            prompt: 'build alpha',
            cwd: process.cwd(),
            batchId: 'release-1',
        });
        const childRes = await dashboardApp.request('http://localhost/api/tasks', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '下游任务 Beta',
                cwd: process.cwd(),
                agent: 'plan',
                prompt: 'verify beta',
                dependsOn: parent.id,
                batchId: 'release-1',
            }),
        });
        expect(childRes.status).toBe(201);
        const child = (await childRes.json() as { task: { id: number; dependsOn: number } }).task;
        expect(child.dependsOn).toBe(parent.id);

        // GET /api/tasks/:id 返回依赖拓扑
        const childDetail = await (await dashboardApp.request(`http://localhost/api/tasks/${child.id}`)).json() as {
            _dependency: { upstream: { id: number } | null; downstream: Array<{ id: number }> };
        };
        expect(childDetail._dependency.upstream?.id).toBe(parent.id);

        // 服务端搜索与 agent 筛选
        const searchRes = await (await dashboardApp.request(
            'http://localhost/api/tasks?search=Beta&agent=plan',
        )).json() as { tasks: Array<{ id: number }>; total: number };
        expect(searchRes.total).toBe(1);
        expect(searchRes.tasks[0]?.id).toBe(child.id);

        // 克隆任务
        const cloneRes = await dashboardApp.request(`http://localhost/api/tasks/${parent.id}/clone`, {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: '前置任务 Alpha (克隆)' }),
        });
        expect(cloneRes.status).toBe(201);
        const cloned = (await cloneRes.json() as { task: { id: number; name: string } }).task;
        expect(cloned.name).toBe('前置任务 Alpha (克隆)');

        // 批量取消 + 批量重试 + 批量删除
        await TaskService.start(cloned.id);
        await TaskService.fail(cloned.id, 'err');
        const batchRetryRes = await dashboardApp.request('http://localhost/api/tasks/batch/retry', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [cloned.id] }),
        });
        expect(batchRetryRes.status).toBe(200);
        expect((await batchRetryRes.json() as { retriedCount: number }).retriedCount).toBe(1);

        const batchCancelRes = await dashboardApp.request('http://localhost/api/tasks/batch/cancel', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [cloned.id] }),
        });
        expect(batchCancelRes.status).toBe(200);
        expect((await batchCancelRes.json() as { cancelledCount: number }).cancelledCount).toBe(1);

        const batchDeleteRes = await dashboardApp.request('http://localhost/api/tasks/batch/delete', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [cloned.id] }),
        });
        expect(batchDeleteRes.status).toBe(200);
        expect((await batchDeleteRes.json() as { deletedCount: number }).deletedCount).toBe(1);

        // GET /api/overview
        const overviewRes = await dashboardApp.request('http://localhost/api/overview');
        expect(overviewRes.status).toBe(200);
        const overviewBody = await overviewRes.json() as { overview: { global: { total: number } } };
        expect(overviewBody.overview.global.total).toBe(2);
    });

    test('GET /api/runs/:id/stream 在读库与订阅之间结束时仍下发 snapshot/done 并关闭流', async () => {
        const task = await TaskService.add({ name: 'SSE 竞态任务', agent: 'build', prompt: 'p', cwd: process.cwd() });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });

        // 模拟：route 读取到 running 后，在 subscribeRunLog 之前 Worker 已完成并触发 emitRunFinished
        const originalGetLogById = TaskRunService.getLogById.bind(TaskRunService);
        let calls = 0;
        TaskRunService.getLogById = async (id, options) => {
            calls += 1;
            const slice = await originalGetLogById(id, options);
            if (calls === 1 && id === run.id) {
                await TaskRunService.done(run.id, 'final-race-output');
                gatewayEvents.emitRunFinished({
                    runId: run.id,
                    taskId: task.id,
                    status: 'done',
                    taskStatus: 'done',
                    cwd: task.cwd,
                });
            }
            return slice;
        };

        try {
            const response = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream`);
            expect(response.status).toBe(200);
            const bodyText = await Promise.race([
                response.text(),
                Bun.sleep(2_000).then(() => '__TIMEOUT__'),
            ]);
            expect(bodyText).not.toBe('__TIMEOUT__');
            expect(bodyText).toContain('event: snapshot');
            expect(bodyText).toContain('event: done');
            expect(bodyText).toContain('final-race-output');

            // 第二种竞态：存在活跃内存缓冲且 emitRunFinished 已触发（sub.finished === true）
            const task2 = await TaskService.add({ name: 'SSE 内存结束竞态', agent: 'build', prompt: 'p', cwd: process.cwd() });
            await TaskService.start(task2.id);
            const run2 = await TaskRunService.create({ taskId: task2.id, status: 'running' });
            gatewayEvents.emitRunStarted({ runId: run2.id, taskId: task2.id, cwd: task2.cwd });
            gatewayEvents.emitRunLog(run2.id, task2.id, 'stdout', 'buffered-line');
            calls = 0;
            TaskRunService.getLogById = async (id, options) => {
                calls += 1;
                const slice = await originalGetLogById(id, options);
                if (calls === 1 && id === run2.id) {
                    await TaskRunService.done(run2.id, 'buffered-line\nfinal-mem-output');
                    gatewayEvents.emitRunFinished({
                        runId: run2.id,
                        taskId: task2.id,
                        status: 'done',
                        taskStatus: 'done',
                        cwd: task2.cwd,
                    });
                }
                return slice;
            };
            const response2 = await dashboardApp.request(`http://localhost/api/runs/${run2.id}/stream`);
            expect(response2.status).toBe(200);
            const bodyText2 = await Promise.race([
                response2.text(),
                Bun.sleep(2_000).then(() => '__TIMEOUT__'),
            ]);
            expect(bodyText2).not.toBe('__TIMEOUT__');
            expect(bodyText2).toContain('event: done');
            expect(bodyText2).toContain('final-mem-output');
        } finally {
            TaskRunService.getLogById = originalGetLogById;
        }
    });

    test('POST /api/tasks/:id/clone 拒绝空 cwd，且 /api/tasks/batch/retry 不受父子 ID 顺序影响', async () => {
        const parent = await TaskService.add({
            name: '批重试父任务',
            agent: 'build',
            prompt: 'p',
            cwd: process.cwd(),
            maxRetries: 0,
        });
        const child = await TaskService.add({
            name: '批重试子任务',
            agent: 'build',
            prompt: 'p',
            cwd: process.cwd(),
            dependsOn: parent.id,
            maxRetries: 0,
        });

        const blankCwdClone = await dashboardApp.request(`http://localhost/api/tasks/${parent.id}/clone`, {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ cwd: '   ' }),
        });
        expect(blankCwdClone.status).toBe(400);

        await TaskService.start(parent.id);
        await TaskService.fail(parent.id, 'failed');
        expect((await TaskService.getById(parent.id))?.status).toBe('dead_letter');
        expect((await TaskService.getById(child.id))?.status).toBe('dead_letter');

        const retryRes = await dashboardApp.request('http://localhost/api/tasks/batch/retry', {
            method: 'POST',
            headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [child.id, parent.id] }),
        });
        expect(retryRes.status).toBe(200);
        const retryBody = await retryRes.json() as { retriedCount: number; retriedIds: number[] };
        expect(retryBody.retriedCount).toBe(2);
        expect(retryBody.retriedIds.sort((a, b) => a - b)).toEqual([parent.id, child.id].sort((a, b) => a - b));
    });

    test('PUT /api/config 并发修改不同配置段不会互相覆写丢更新', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-config-race-'));
        const configPath = join(dir, 'supertask.json');
        const prevConfigPath = process.env.SUPERTASK_CONFIG_PATH;
        process.env.SUPERTASK_CONFIG_PATH = configPath;

        try {
            writeFileSync(configPath, JSON.stringify({
                configVersion: 2,
                worker: { maxConcurrency: 2, pollIntervalMs: 1000 },
                scheduler: { enabled: true, checkIntervalMs: 1000 },
            }));

            const [r1, r2] = await Promise.all([
                dashboardApp.request('http://localhost/api/config', {
                    method: 'PUT',
                    headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ worker: { maxConcurrency: 5 } }),
                }),
                dashboardApp.request('http://localhost/api/config', {
                    method: 'PUT',
                    headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
                    body: JSON.stringify({ scheduler: { checkIntervalMs: 3000 } }),
                }),
            ]);
            expect(r1.status).toBe(200);
            expect(r2.status).toBe(200);

            const saved = JSON.parse(readFileSync(configPath, 'utf8')) as {
                worker: { maxConcurrency: number };
                scheduler: { checkIntervalMs: number };
            };
            expect(saved.worker.maxConcurrency).toBe(5);
            expect(saved.scheduler.checkIntervalMs).toBe(3000);
        } finally {
            if (prevConfigPath === undefined) delete process.env.SUPERTASK_CONFIG_PATH;
            else process.env.SUPERTASK_CONFIG_PATH = prevConfigPath;
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('/api/runs/:id/stream 校验实例/库身份、支持 tail 截断，且非内存活跃 run 外部结束后自动闭合', async () => {
        const task = await TaskService.add({
            name: 'SSE 身份与外部结束测试',
            agent: 'build',
            prompt: 'test stream',
            cwd: process.cwd(),
        });
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });

        // 1. 身份/库作用域不匹配时原子拒绝（409）
        const wrongPid = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream?expectedPid=99999999`);
        expect(wrongPid.status).toBe(409);

        const wrongDb = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream?expectedDb=${encodeURIComponent('/tmp/definitely-other.db')}`);
        expect(wrongDb.status).toBe(409);

        // 2. 非内存活跃 running run 被外部直接写入终态后，轮询复查应发送 done 并自动关闭流
        const streamRes = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream?expectedPid=${process.pid}`);
        expect(streamRes.status).toBe(200);
        setTimeout(() => {
            void TaskRunService.fail(run.id, 'line-a\nline-b\nline-c');
        }, 120);
        const body = await streamRes.text();
        expect(body).toContain('event: done');
        expect(body).toContain('line-c');

        // 3. 已完成 run 支持 tail 参数只回放最后 N 行 snapshot
        const tailRes = await dashboardApp.request(`http://localhost/api/runs/${run.id}/stream?tail=1`);
        expect(tailRes.status).toBe(200);
        const tailBody = await tailRes.text();
        const snapshotFrame = tailBody.split('\n\n').find((frame) => frame.startsWith('event: snapshot')) ?? '';
        expect(snapshotFrame).toContain('"raw":"line-c"');
        expect(snapshotFrame).not.toContain('line-a');
    });

    test('/runs?cwd=__supertask_legacy__ 仅展示并统计旧版无目录任务的执行记录', async () => {
        const normalTask = await TaskService.add({
            name: '正常项目任务',
            agent: 'build',
            prompt: 'p',
            cwd: process.cwd(),
        });
        await TaskRunService.create({ taskId: normalTask.id, status: 'done' });

        const legacyInserted = await testDb.db.insert(testDb.schema.tasks).values({
            name: '旧版无目录任务',
            agent: 'build',
            prompt: 'legacy',
            cwd: null,
            status: 'done',
        }).returning().get();
        await TaskRunService.create({ taskId: legacyInserted.id, status: 'done' });

        const res = await dashboardApp.request('http://localhost/runs?cwd=__supertask_legacy__');
        expect(res.status).toBe(200);
        const html = await res.text();
        expect(html).toContain('旧版无目录任务');
        expect(html).not.toContain('正常项目任务');
        expect(html).toContain('<span class="kpi-count">1</span>');
    });

    test('SSR 精简体积与数据覆盖：Sprite 复用、共享行菜单、长 prompt title 截断、超 200 任务筛选项与 UNION 批次占用', async () => {
        const projectA = process.cwd();
        const projectB = tmpdir();
        // 插入 205 条老任务，再插入 1 条带新 Agent 和新 Batch 的任务，验证筛选项不局限于前 200 条
        await testDb.db.insert(testDb.schema.tasks).values([
            ...Array.from({ length: 205 }, (_, idx) => ({
                name: `老任务-${idx}`,
                agent: 'build',
                prompt: idx === 0 ? 'A'.repeat(400) : '短提示词',
                cwd: projectA,
                batchId: 'batch-initial',
            })),
            {
                name: '第 206 条新能力任务',
                agent: 'z-special-agent',
                prompt: 'B'.repeat(300),
                cwd: projectA,
                batchId: 'z-batch-206',
            },
            {
                name: '项目 B 专属任务',
                agent: 'only-in-b',
                prompt: '短提示词',
                cwd: projectB,
                batchId: 'batch-b-only',
            },
        ]);

        // 验证 UNION 批次占用查询：已取消但仍有 running run 的任务也应占用同批次
        const blockingTask = await TaskService.add({
            name: '正在退出的同批次任务',
            agent: 'build',
            prompt: 'running run',
            cwd: projectA,
            batchId: 'busy-union-batch',
        });
        await TaskService.start(blockingTask.id);
        await TaskRunService.create({ taskId: blockingTask.id, status: 'running' });
        await TaskService.cancel(blockingTask.id);
        await TaskService.add({
            name: '等待批次释放的任务',
            agent: 'build',
            prompt: 'waiting batch',
            cwd: projectA,
            batchId: 'busy-union-batch',
        });

        const html = await (await dashboardApp.request(
            `http://localhost/?cwd=${encodeURIComponent(projectA)}`,
        )).text();

        // 1. 筛选项覆盖超过 200 条后的新 Agent/Batch，且按当前 cwd 作用域隔离
        expect(html).toContain('<option>z-special-agent</option>');
        expect(html).toContain('<option>z-batch-206</option>');
        expect(html).not.toContain('only-in-b');
        expect(html).not.toContain('batch-b-only');

        // 2. UNION 批次占用提示正常命中
        expect(html).toContain('批次占用');

        // 3. Boot payload 极小（<300B），i18n 拆为独立静态脚本
        const bootMatch = html.match(/<script type="application\/json" id="supertask-boot">([^<]+)<\/script>/);
        expect(bootMatch).not.toBeNull();
        expect(bootMatch![1].length).toBeLessThan(300);
        expect(html).toContain('/assets/i18n-zh-CN.js?v=');

        // 4. SVG Sprite + <use> 复用，tbody 内不再预渲染隐藏 .menu-dropdown
        expect(html).toContain('<symbol id="ic-more"');
        expect(html).toContain('<use href="#ic-more"/>');
        expect(html).toContain('id="global-row-menu"');
        expect(html).toContain('id="toast-region" class="toast-region" popover="manual"');
        const tbodyMatch = html.match(/<tbody>([\s\S]*?)<\/tbody>/);
        expect(tbodyMatch).not.toBeNull();
        expect(tbodyMatch![1]).not.toContain('menu-dropdown');

        // 5. 长 prompt title 截断至 240 字符，短 prompt 不输出 title
        expect(tbodyMatch![1]).toContain(`title="${'B'.repeat(240)}"`);
        expect(tbodyMatch![1]).not.toContain('B'.repeat(241));
        expect(tbodyMatch![1]).not.toContain('title="短提示词"');
    });

    test('Round 3 Web 边界：单 Tab 批次输出显式 value、弹窗草稿保护与嵌套 dialog Toast 归位', async () => {
        const cwd = process.cwd();
        await TaskService.add({
            name: '含单Tab批次任务',
            agent: 'build',
            prompt: '测试单 Tab 批次不被 option 文本折叠成空格',
            cwd,
            batchId: '甲\t乙',
        });
        const html = await (await dashboardApp.request(`http://localhost/?cwd=${encodeURIComponent(cwd)}`)).text();
        expect(html).toContain('<option value="甲\t乙">甲\t乙</option>');

        expect(APP_JS).toContain('bindToastReturnOnDialogClose');
        expect(APP_JS).toContain('deferredBackgroundRefresh');
        expect(APP_JS).toContain('scheduleSseResyncRetry');
        expect(APP_CSS).toContain('max-height: calc(100vh - 16px); overflow-y: auto;');
    });

    test('UI/UX 评审优化：异常任务主按钮为重试、禁用模板不误报下次执行、空态提供可操作出口', async () => {
        const cwd = process.cwd();
        const failedTask = await TaskService.add({
            name: '认证失效的对账任务',
            agent: 'build',
            prompt: '校验供应商对账单',
            cwd,
            maxRetries: 0,
        });
        await TaskService.start(failedTask.id);
        const failedRun = await TaskRunService.create({ taskId: failedTask.id, status: 'running' });
        await TaskRunService.updateSessionId(failedRun.id, 'ses_failed_retry1');
        await TaskRunService.fail(failedRun.id, 'HTTP 401');
        await TaskService.fail(failedTask.id, 'HTTP 401');

        const tasksHtml = await (await dashboardApp.request(`http://localhost/?cwd=${encodeURIComponent(cwd)}`)).text();
        // 异常任务即使存在 sessionId，行尾主按钮仍优先展示「重试」，「继续会话」移入溢出菜单
        expect(tasksHtml).toContain(`onclick="retryTask(${failedTask.id})"`);
        expect(tasksHtml).not.toContain(`onclick="copySessionCommand(${failedRun.id})"`);
        expect(tasksHtml).toContain(`data-menu-task-id="${failedTask.id}"`);
        expect(tasksHtml).toContain(`data-menu-run-id="${failedRun.id}"`);
        expect(tasksHtml).toContain('mobile-status-badge');

        // 筛选无结果时区分「无匹配任务」并提供保留 cwd 的「清除筛选」
        const noMatchHtml = await (
            await dashboardApp.request(`http://localhost/?cwd=${encodeURIComponent(cwd)}&agent=nonexistent-agent`)
        ).text();
        expect(noMatchHtml).toContain('无匹配任务');
        expect(noMatchHtml).toContain(`href="/?cwd=${encodeURIComponent(cwd)}"`);

        // 仅 status 筛选为空时保留「暂无任务」文案并提供保留 cwd 的「清除筛选」
        const statusEmptyHtml = await (
            await dashboardApp.request(`http://localhost/?cwd=${encodeURIComponent(cwd)}&status=running`)
        ).text();
        expect(statusEmptyHtml).toContain('暂无任务');
        expect(statusEmptyHtml).toContain(`href="/?cwd=${encodeURIComponent(cwd)}"`);

        // 禁用态定时任务（即使 nextRunAt 已过期）不得误报「即将执行」
        const tmpl = await TaskTemplateService.create({
            name: '已暂停的一次性巡检',
            agent: 'build',
            prompt: '检查状态',
            cwd,
            scheduleType: 'delayed',
            runAt: Date.now() - 60_000,
        });
        await TaskTemplateService.disable(tmpl.id);
        const tmplHtml = await (await dashboardApp.request('http://localhost/templates')).text();
        expect(tmplHtml).toContain(`data-template-row data-template-id="${tmpl.id}"`);
        expect(tmplHtml).not.toContain('即将执行');

        // 执行记录页带状态筛选为空时提供保留 cwd 的「清除筛选」
        const emptyRunsHtml = await (
            await dashboardApp.request(`http://localhost/runs?status=done&cwd=${encodeURIComponent(cwd)}`)
        ).text();
        expect(emptyRunsHtml).toContain(`href="/runs?cwd=${encodeURIComponent(cwd)}"`);
    });

    test('真正空列表在任务页与定时页展示直接新建入口', async () => {
        const tasksHtml = await (await dashboardApp.request('http://localhost/')).text();
        expect(tasksHtml).toContain('data-empty-action="create-task"');
        const tmplHtml = await (await dashboardApp.request('http://localhost/templates')).text();
        expect(tmplHtml).toContain('data-empty-action="create-template"');
    });
});
