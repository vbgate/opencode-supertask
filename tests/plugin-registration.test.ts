import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import SuperTaskDefault, {
    resetPluginInitStateForTest,
    setupSuperTaskV2,
    shouldAttemptGatewayReplacement,
    SuperTaskPlugin,
    type V2PluginContext,
} from '../plugin/supertask';
import { setupTestDb } from './helpers/mock-db';
import { TaskService } from '../src/core/services/task.service';
import { TaskRunService } from '../src/core/services/task-run.service';
import { getPackageVersion } from '../src/core/package-version';
import { MANAGED_RUN_ENV, MANAGED_RUN_ENV_VALUE } from '../src/core/launch-protocol';

const originalPm2Bin = process.env.SUPERTASK_PM2_BIN;

const EXPECTED_TOOLS = [
    'supertask_add',
    'supertask_cancel',
    'supertask_clone',
    'supertask_edit',
    'supertask_get',
    'supertask_list',
    'supertask_logs',
    'supertask_next',
    'supertask_retry',
    'supertask_schedule',
    'supertask_status',
    'supertask_upgrade',
];

interface RuntimeSchema {
    description?: string;
    safeParse(value: unknown): { success: boolean };
}

describe('OpenCode 插件注册', () => {
    beforeEach(() => {
        setupTestDb();
        resetPluginInitStateForTest();
        process.env.SUPERTASK_PM2_BIN = '/definitely/missing/supertask-test-pm2';
    });

    afterAll(() => {
        if (originalPm2Bin === undefined) delete process.env.SUPERTASK_PM2_BIN;
        else process.env.SUPERTASK_PM2_BIN = originalPm2Bin;
    });

    test('只注册不会绕过 Gateway 执行所有权的 12 个工具并注入系统说明', async () => {
        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const registeredNames = Object.keys(hooks.tool ?? {}).sort();
        expect(registeredNames).toEqual(EXPECTED_TOOLS);
        expect(registeredNames).not.toContain('supertask_start');
        expect(registeredNames).not.toContain('supertask_done');
        expect(registeredNames).not.toContain('supertask_fail');

        // 任何工具的 Schema 都不得再误导模型传入 cwd
        for (const [, definition] of Object.entries(hooks.tool ?? {})) {
            expect(definition.args).not.toHaveProperty('cwd');
        }

        const output = { system: [] as string[] };
        await hooks['experimental.chat.system.transform']?.(
            {} as Parameters<NonNullable<typeof hooks['experimental.chat.system.transform']>>[0],
            output,
        );
        expect(output.system).toHaveLength(1);
        expect(output.system[0]).toContain('supertask_schedule');
        expect(output.system[0]).toContain('supertask_logs');
        expect(output.system[0]).toContain('supertask_clone');
        expect(output.system[0]).toContain('所有具有相同非空 `batchId` 的任务也不会同时执行');
        expect(output.system[0]).toContain('即使任务属于不同项目目录');
        expect(output.system[0]).toContain('`globalBatch.activeRunning`');
        expect(output.system[0]).toContain('若任务 B 必须等待任务 A 完成');

        const add = hooks.tool?.supertask_add;
        const schedule = hooks.tool?.supertask_schedule;
        if (!add || !schedule) throw new Error('任务创建工具未注册');
        const addArgs = add.args as unknown as { batchId: RuntimeSchema; variant: RuntimeSchema };
        const scheduleArgs = schedule.args as unknown as {
            batchId: RuntimeSchema;
            variant: RuntimeSchema;
            max_instances: RuntimeSchema;
        };
        expect(add.description).toContain('跨项目的相同非空 batchId 任务全局严格串行');
        expect(scheduleArgs.batchId.description).toContain('不会同时执行');
        expect(scheduleArgs.max_instances.description).toContain('自动调度');
        expect(scheduleArgs.max_instances.description).toContain('排队');
        expect(scheduleArgs.max_instances.description).toContain('手动立即运行不受此限制');
        expect(addArgs.batchId.safeParse(undefined).success).toBe(true);
        expect(addArgs.batchId.safeParse('').success).toBe(false);
        expect(addArgs.variant.safeParse('xhigh').success).toBe(true);
        expect(addArgs.variant.safeParse('   ').success).toBe(false);
        expect(scheduleArgs.variant.safeParse('high').success).toBe(true);
        expect(scheduleArgs.batchId.safeParse('   ').success).toBe(false);
    });

    test('默认导出同时满足 1.x server 与 2.x setup 加载器', () => {
        expect(SuperTaskDefault.id).toBe('opencode-supertask');
        expect(SuperTaskDefault.server).toBe(SuperTaskPlugin);
        expect(SuperTaskDefault.setup).toBe(setupSuperTaskV2);
    });

    test('OpenCode 2.x 每个项目位置各自注册工具并按该位置限定 cwd、注入系统说明', async () => {
        const locations = [process.cwd(), tmpdir()];
        const registered: Array<{ directory: string; tools: Map<string, (input: unknown) => Promise<{ content: string }>> }> = [];
        const systems: string[][] = [];
        for (const directory of locations) {
            const tools = new Map<string, (input: unknown) => Promise<{ content: string }>>();
            const context: V2PluginContext = {
                location: { directory },
                tool: {
                    transform: async (callback) => {
                        callback({ add: (tool) => {
                            expect(tool.input).toMatchObject({ type: 'object' });
                            expect(tool.input).not.toHaveProperty('$schema');
                            const props = (tool.input as { properties?: Record<string, unknown> }).properties ?? {};
                            expect(props).not.toHaveProperty('cwd');
                            tools.set(tool.name, tool.execute);
                        } });
                    },
                },
                session: {
                    hook: async (_name, callback) => {
                        const event = { system: [] as Array<{ type: 'text'; text: string }> };
                        callback(event);
                        systems.push(event.system.map((part) => part.text));
                    },
                },
            };
            await setupSuperTaskV2(context);
            registered.push({ directory, tools });
        }

        for (const { directory, tools } of registered) {
            expect([...tools.keys()].sort()).toEqual(EXPECTED_TOOLS);
            const added = JSON.parse((await tools.get('supertask_add')!({
                name: '  v2  ',
                agent: 'build',
                prompt: 'p',
                cwd: '/forged/path/ignored',
            })).content) as { id: number };
            expect(await TaskService.getById(added.id)).toMatchObject({ name: 'v2', cwd: directory });
            const invalid = JSON.parse((await tools.get('supertask_add')!({ name: '', agent: 'build', prompt: 'p' })).content) as { error?: string };
            expect(invalid.error).toBeTruthy();
        }
        expect(systems).toHaveLength(2);
        expect(systems[0][0]).toContain('supertask_schedule');
    });

    test('按 batchId 查询时同时返回当前项目和跨项目占用状态', async () => {
        const otherProjectTask = await TaskService.add({
            name: '其他项目批次任务',
            agent: 'build',
            prompt: '占用全局批次',
            cwd: '/tmp',
            batchId: 'shared-batch',
        });
        await TaskService.start(otherProjectTask.id);

        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const status = hooks.tool?.supertask_status;
        if (!status) throw new Error('supertask_status 未注册');
        const result = JSON.parse(await status.execute(
            { batchId: 'shared-batch' },
            { directory: process.cwd() } as Parameters<typeof status.execute>[1],
        )) as {
            total: number;
            activeRunning: number;
            blockedByOtherProject: boolean;
            globalBatch: { total: number; activeRunning: number };
        };

        expect(result.total).toBe(0);
        expect(result.activeRunning).toBe(0);
        expect(result.globalBatch).toMatchObject({ total: 1, activeRunning: 1 });
        expect(result.blockedByOtherProject).toBe(true);
    });

    test('supertask_list 返回精简摘要不带巨型 resultLog，支持 batchId/search/agent 筛选', async () => {
        const hugeLog = `${JSON.stringify({ type: 'text', part: { type: 'text', text: '最终执行摘要内容' } })}\n${'X'.repeat(40_000)}`;
        const taskA = await TaskService.add({
            name: '构建后端服务',
            agent: 'build',
            prompt: '请运行完整构建并检查依赖 '.repeat(20),
            cwd: process.cwd(),
            batchId: 'release-1',
        });
        await TaskService.start(taskA.id);
        await TaskService.done(taskA.id, hugeLog);

        await TaskService.add({
            name: '前端样式审查',
            agent: 'review',
            prompt: '检查按钮间距',
            cwd: process.cwd(),
            batchId: 'ui-2',
        });

        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const listTool = hooks.tool?.supertask_list;
        if (!listTool) throw new Error('supertask_list 未注册');
        const ctx = { directory: process.cwd() } as Parameters<typeof listTool.execute>[1];

        const raw = await listTool.execute({ batchId: 'release-1', agent: 'build', search: '后端' }, ctx);
        expect(raw.length).toBeLessThan(2_000);
        const items = JSON.parse(raw) as Array<Record<string, unknown>>;
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            id: taskA.id,
            name: '构建后端服务',
            title: '构建后端服务',
            status: 'done',
            agent: 'build',
            batchId: 'release-1',
            hasResultLog: true,
        });
        expect(items[0]).not.toHaveProperty('resultLog');
        expect(String(items[0].promptPreview).length).toBeLessThanOrEqual(240);
        expect(String(items[0].resultSummary)).toContain('最终执行摘要内容');
    });

    test('supertask_get 返回完整排障字段、截断日志与最新 run 元数据', async () => {
        const task = await TaskService.add({
            name: '发布前检查',
            agent: 'build',
            model: 'openai/gpt-5',
            variant: 'high',
            prompt: '执行检查',
            cwd: process.cwd(),
            batchId: 'deploy',
            maxRetries: 2,
        });
        await TaskService.start(task.id);
        const run = await TaskRunService.create({
            taskId: task.id,
            model: 'openai/gpt-5',
            variant: 'high',
            status: 'running',
            sessionId: 'ses_diag_123',
        });
        const longLog = `${'A'.repeat(3_000)}\nopencode 退出码 2`;
        await TaskService.failRun(task.id, run.id, longLog);

        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const getTool = hooks.tool?.supertask_get;
        if (!getTool) throw new Error('supertask_get 未注册');
        const ctx = { directory: process.cwd() } as Parameters<typeof getTool.execute>[1];

        const detail = JSON.parse(await getTool.execute({ id: task.id, log_tail_chars: 500 }, ctx)) as {
            id: number;
            title: string;
            status: string;
            retryCount: number;
            maxRetries: number;
            batchId: string;
            resultSummary: string;
            resultLog: string;
            resultLogTruncated: boolean;
            latestRun: { id: number; sessionId: string; exitCode: number; durationMs: number | null };
        };

        expect(detail).toMatchObject({
            id: task.id,
            title: '发布前检查',
            status: 'failed',
            retryCount: 1,
            maxRetries: 2,
            batchId: 'deploy',
            resultLogTruncated: true,
        });
        expect(detail.resultLog.length).toBe(500);
        expect(detail.resultSummary).toContain('opencode 退出码 2');
        expect(detail.latestRun).toMatchObject({
            id: run.id,
            sessionId: 'ses_diag_123',
            exitCode: 2,
        });
        expect(typeof detail.latestRun.durationMs).toBe('number');
    });

    test('supertask_edit / supertask_cancel / supertask_clone / supertask_logs 完整闭环与项目隔离', async () => {
        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const ctx = { directory: process.cwd() } as Parameters<NonNullable<typeof hooks.tool>['supertask_add']['execute']>[1];

        const created = JSON.parse(await hooks.tool!.supertask_add.execute({
            name: '原始任务',
            agent: 'build',
            prompt: '原始提示词',
            batchId: 'b1',
        }, ctx)) as { id: number };

        const edited = JSON.parse(await hooks.tool!.supertask_edit.execute({
            id: created.id,
            name: '已修改任务',
            clear_batch: true,
            importance: 5,
        }, ctx)) as { id: number; status: string; updated: boolean };
        expect(edited).toEqual({ id: created.id, status: 'pending', updated: true });
        expect(await TaskService.getById(created.id)).toMatchObject({
            name: '已修改任务',
            batchId: null,
            importance: 5,
        });

        // 模拟执行并写入多行日志
        await TaskService.start(created.id);
        const run = await TaskRunService.create({
            taskId: created.id,
            status: 'running',
            sessionId: 'ses_logs_1',
        });
        await TaskService.completeRun(created.id, run.id, 'line1\nline2\nline3\nline4');

        // 按 task id 读取尾部 2 行
        const logsByTask = JSON.parse(await hooks.tool!.supertask_logs.execute({
            id: created.id,
            tail_lines: 2,
        }, ctx)) as { taskId: number; runId: number; truncated: boolean; log: string };
        expect(logsByTask).toMatchObject({
            taskId: created.id,
            runId: run.id,
            truncated: true,
            log: 'line3\nline4',
        });

        // 其他项目的 runId 不得跨项目泄露
        const otherTask = await TaskService.add({
            name: '其他项目任务',
            agent: 'build',
            prompt: 'secret',
            cwd: '/tmp',
        });
        await TaskService.start(otherTask.id);
        const otherRun = await TaskRunService.create({ taskId: otherTask.id, status: 'running' });
        await TaskService.completeRun(otherTask.id, otherRun.id, 'SECRET_LOG');
        const deniedLog = JSON.parse(await hooks.tool!.supertask_logs.execute({ runId: otherRun.id }, ctx)) as { error?: string };
        expect(deniedLog.error).toBe('Run not found');

        // 克隆已完成任务并取消克隆出的新任务
        const cloned = JSON.parse(await hooks.tool!.supertask_clone.execute({
            id: created.id,
            name: '克隆再跑',
            prompt: '更新后的提示词',
        }, ctx)) as { id: number; clonedFrom: number; status: string };
        expect(cloned).toMatchObject({ clonedFrom: created.id, status: 'pending' });
        expect(await TaskService.getById(cloned.id)).toMatchObject({
            name: '克隆再跑',
            prompt: '更新后的提示词',
            cwd: process.cwd(),
        });

        const cancelled = JSON.parse(await hooks.tool!.supertask_cancel.execute({ id: cloned.id }, ctx)) as { id: number; status: string };
        expect(cancelled).toEqual({ id: cloned.id, status: 'cancelled' });
    });

    test('ensureInit 遇到瞬态失败不锁死整会话写入，Gateway 就绪后自动自愈（Bug #7）', async () => {
        const { sqlite } = setupTestDb();
        resetPluginInitStateForTest();

        // 模拟锁中存在一个版本不匹配的 fresh Gateway 且无 pm2（首次写入被阻止）
        const now = Date.now();
        sqlite.query(
            'INSERT OR REPLACE INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at, version) VALUES (1, ?, ?, ?, ?, ?)',
        ).run(process.pid, now, now, now, '0.0.1');

        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const ctx = { directory: process.cwd() } as Parameters<NonNullable<typeof hooks.tool>['supertask_add']['execute']>[1];

        const firstAttempt = JSON.parse(await hooks.tool!.supertask_add.execute({
            name: '瞬态失败时尝试写入',
            agent: 'build',
            prompt: '第一次应被拦截',
        }, ctx)) as { error?: string };
        expect(firstAttempt.error).toContain('已阻止队列写入');

        // Gateway 完成升级并写入匹配版本的 fresh ready 锁后，同会话下一次写入必须自愈成功
        const healedNow = Date.now();
        sqlite.query(
            'UPDATE gateway_lock SET heartbeat_at = ?, ready_at = ?, version = ? WHERE id = 1',
        ).run(healedNow, healedNow, getPackageVersion());

        const secondAttempt = JSON.parse(await hooks.tool!.supertask_add.execute({
            name: '自愈后写入',
            agent: 'build',
            prompt: '第二次应成功',
        }, ctx)) as { id?: number; status?: string; error?: string };
        expect(secondAttempt.error).toBeUndefined();
        expect(secondAttempt.status).toBe('created');
        expect(secondAttempt.id).toBeGreaterThan(0);
    });

    test('新插件可自动替换旧 Gateway，旧 OpenCode 进程不会反向降级新 Gateway', () => {
        expect(shouldAttemptGatewayReplacement('0.1.28', '0.1.27')).toBe(true);
        expect(shouldAttemptGatewayReplacement('0.1.27', '0.1.28')).toBe(false);
        expect(shouldAttemptGatewayReplacement('0.2.0-beta.1', '0.2.0')).toBe(false);
        expect(shouldAttemptGatewayReplacement('0.2.0', '0.2.0-beta.2')).toBe(true);
        expect(shouldAttemptGatewayReplacement('0.2.0-beta.2', '0.2.0-beta.1')).toBe(true);
        expect(shouldAttemptGatewayReplacement('0.2.0-beta.1', '0.2.0-beta.2')).toBe(false);
        expect(shouldAttemptGatewayReplacement('0.1.28', null)).toBe(true);
        expect(shouldAttemptGatewayReplacement('invalid', '0.1.27')).toBe(false);
    });

    test('锁中记录更新版本的 Gateway 即使暂未就绪，旧插件也不会调用 PM2 替换它', () => {
        const dir = mkdtempSync(join(tmpdir(), 'supertask-plugin-downgrade-'));
        try {
            const pm2Log = join(dir, 'pm2.log');
            const fakePm2 = join(dir, 'pm2');
            writeFileSync(fakePm2, `#!/bin/sh\necho "$@" >> ${JSON.stringify(pm2Log)}\necho '[]'\n`, { mode: 0o755 });
            const script = `
const { sqlite } = await import(${JSON.stringify(join(process.cwd(), 'src/core/db/index.ts'))});
sqlite.query('INSERT OR REPLACE INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at, version) VALUES (1, 999999, 1, 1, 1, ?)').run('999.0.0');
const { SuperTaskPlugin } = await import(${JSON.stringify(join(process.cwd(), 'plugin/supertask.ts'))});
const hooks = await SuperTaskPlugin({});
const output = await hooks.tool.supertask_add.execute({ name: 'n', agent: 'build', prompt: 'p' }, { directory: process.cwd() });
console.log(output);
`;
            const result = spawnSync(process.execPath, ['-e', script], {
                cwd: process.cwd(),
                encoding: 'utf8',
                timeout: 30_000,
                env: { ...process.env, SUPERTASK_DB_PATH: join(dir, 'tasks.db'), SUPERTASK_PM2_BIN: fakePm2 },
            });
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}').error).toContain('999.0.0');
            expect(existsSync(pm2Log)).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('任务作用域使用 OpenCode 工具上下文目录，忽略调用者伪造的 cwd', async () => {
        const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
        const add = hooks.tool?.supertask_add;
        if (!add) throw new Error('supertask_add 未注册');
        const context = {
            directory: process.cwd(),
        } as Parameters<typeof add.execute>[1];

        const output = JSON.parse(await add.execute({
            name: '上下文隔离',
            agent: 'build',
            prompt: '验证 cwd',
            model: 'openai/gpt-5.6-sol',
            variant: 'xhigh',
            cwd: `${process.cwd()}/package.json`,
        } as Parameters<typeof add.execute>[0], context)) as { id: number };

        expect(await TaskService.getById(output.id)).toMatchObject({
            cwd: process.cwd(),
            model: 'openai/gpt-5.6-sol',
            variant: 'xhigh',
        });
    });

    test('Gateway 管理的队列任务拒绝在自身受管执行上下文内升级', async () => {
        const originalManagedRun = process.env[MANAGED_RUN_ENV];
        process.env[MANAGED_RUN_ENV] = MANAGED_RUN_ENV_VALUE;
        try {
            const hooks = await SuperTaskPlugin({} as Parameters<typeof SuperTaskPlugin>[0]);
            const upgrade = hooks.tool?.supertask_upgrade;
            if (!upgrade) throw new Error('supertask_upgrade 未注册');

            const output = JSON.parse(await upgrade.execute(
                {},
                {} as Parameters<typeof upgrade.execute>[1],
            )) as { success: boolean; error: string; hint: string };

            expect(output.success).toBe(false);
            expect(output.error).toContain('不能升级');
            expect(output.hint).toContain('supertask upgrade');
        } finally {
            if (originalManagedRun === undefined) delete process.env[MANAGED_RUN_ENV];
            else process.env[MANAGED_RUN_ENV] = originalManagedRun;
        }
    });
});
