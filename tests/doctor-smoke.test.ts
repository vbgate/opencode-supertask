import { beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb } from './helpers/mock-db';
import { runDoctorSmoke } from '../src/cli/doctor-smoke';
import { TaskService } from '../src/core/services/task.service';
import { TaskRunService } from '../src/core/services/task-run.service';

describe('doctor real smoke task', () => {
    beforeEach(() => {
        setupTestDb();
    });

    test('只有 Gateway 完成任务且返回预期标记才通过', async () => {
        const marker = 'SUPERTASK_SMOKE_TEST_OK';
        const pendingResult = runDoctorSmoke({
            agent: 'build',
            model: 'openai/test-model',
            variant: 'xhigh',
            cwd: process.cwd(),
            timeoutMs: 2_000,
            marker,
            pollIntervalMs: 10,
        });

        let task = (await TaskService.list({ category: 'diagnostic' }))[0];
        while (!task) {
            await Bun.sleep(5);
            task = (await TaskService.list({ category: 'diagnostic' }))[0];
        }
        await TaskService.start(task.id);
        const run = await TaskRunService.create({
            taskId: task.id,
            model: task.model,
            variant: task.variant,
            status: 'running',
        });
        await TaskService.completeRun(task.id, run.id, JSON.stringify({
            type: 'text',
            part: { type: 'text', text: marker },
        }));

        expect(await pendingResult).toMatchObject({
            ok: true,
            taskId: task.id,
            runId: run.id,
            status: 'done',
            agent: 'build',
            model: 'openai/test-model',
            variant: 'xhigh',
            cwd: process.cwd(),
            error: null,
        });
    });

    test('OpenCode 成功退出但输出不匹配时仍失败', async () => {
        const pendingResult = runDoctorSmoke({
            agent: 'build',
            cwd: process.cwd(),
            timeoutMs: 2_000,
            marker: 'EXPECTED_MARKER',
            pollIntervalMs: 10,
        });

        let task = (await TaskService.list({ category: 'diagnostic' }))[0];
        while (!task) {
            await Bun.sleep(5);
            task = (await TaskService.list({ category: 'diagnostic' }))[0];
        }
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await TaskService.completeRun(task.id, run.id, JSON.stringify({
            type: 'text', part: { type: 'text', text: 'prefix EXPECTED_MARKER suffix' },
        }));

        expect(await pendingResult).toMatchObject({
            ok: false,
            taskId: task.id,
            runId: run.id,
            status: 'done',
            error: 'OpenCode 已退出成功，但模型文本不是预期的精确标记',
        });
    });

    test('进入 dead_letter 时立即失败并附带日志尾部', async () => {
        const pendingResult = runDoctorSmoke({
            agent: 'build',
            cwd: process.cwd(),
            timeoutMs: 2_000,
            marker: 'DEAD_MARKER',
            pollIntervalMs: 10,
        });

        let task = (await TaskService.list({ category: 'diagnostic' }))[0];
        while (!task) {
            await Bun.sleep(5);
            task = (await TaskService.list({ category: 'diagnostic' }))[0];
        }
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await TaskService.failRun(task.id, run.id, '模型配置无效', { setDeadLetter: true });

        expect(await pendingResult).toMatchObject({
            ok: false,
            taskId: task.id,
            runId: run.id,
            status: 'dead_letter',
            error: '模型配置无效',
        });
    });

    test('冒烟任务在完成前被删除时返回 missing 失败', async () => {
        const pendingResult = runDoctorSmoke({
            agent: 'build',
            cwd: process.cwd(),
            timeoutMs: 2_000,
            marker: 'DEL_MARKER',
            pollIntervalMs: 10,
        });

        let task = (await TaskService.list({ category: 'diagnostic' }))[0];
        while (!task) {
            await Bun.sleep(5);
            task = (await TaskService.list({ category: 'diagnostic' }))[0];
        }
        await TaskService.delete(task.id);

        expect(await pendingResult).toMatchObject({
            ok: false,
            taskId: task.id,
            status: 'missing',
            error: '冒烟任务在完成前被删除',
        });
    });

    test('超时未完成时自动请求取消并返回 cancelled 最新状态', async () => {
        const result = await runDoctorSmoke({
            agent: 'build',
            cwd: process.cwd(),
            timeoutMs: 1_000,
            marker: 'TIMEOUT_MARKER',
            pollIntervalMs: 20,
        });

        expect(result.ok).toBe(false);
        expect(result.status).toBe('cancelled');
        expect(result.error).toContain('超过 1000ms');
        const task = await TaskService.getById(result.taskId);
        expect(task?.status).toBe('cancelled');
    });

    test('任务在最后一次 sleep 跨越 deadline 临界点完成时返回 ok: true 而非误报超时（Bug #8）', async () => {
        const marker = 'BOUNDARY_DONE_MARKER';
        const pendingResult = runDoctorSmoke({
            agent: 'build',
            cwd: process.cwd(),
            timeoutMs: 1_000,
            marker,
            pollIntervalMs: 1_500,
        });

        let task = (await TaskService.list({ category: 'diagnostic' }))[0];
        while (!task) {
            await Bun.sleep(5);
            task = (await TaskService.list({ category: 'diagnostic' }))[0];
        }
        // 在轮询进入长 sleep（将直接跨过 deadline）后完成任务，退出循环后必须补判终态并返回 ok: true
        await Bun.sleep(30);
        await TaskService.start(task.id);
        const run = await TaskRunService.create({ taskId: task.id, status: 'running' });
        await TaskService.completeRun(task.id, run.id, JSON.stringify({
            type: 'text',
            part: { type: 'text', text: marker },
        }));

        const result = await pendingResult;
        expect(result).toMatchObject({
            ok: true,
            taskId: task.id,
            runId: run.id,
            status: 'done',
            error: null,
        });
    });

    test('超时后调用 cancel 时任务恰好刚 done 返回 null，应评估真实终态而非返回“已请求取消”', async () => {
        const marker = 'RACE_CANCEL_DONE_MARKER';
        const originalCancel = TaskService.cancel;
        let injected = false;
        TaskService.cancel = async (id, options) => {
            if (!injected) {
                injected = true;
                await TaskService.start(id);
                const run = await TaskRunService.create({ taskId: id, status: 'running' });
                await TaskService.completeRun(id, run.id, JSON.stringify({
                    type: 'text',
                    part: { type: 'text', text: marker },
                }));
            }
            return originalCancel.call(TaskService, id, options);
        };
        try {
            const result = await runDoctorSmoke({
                agent: 'build',
                cwd: process.cwd(),
                timeoutMs: 1_000,
                marker,
                pollIntervalMs: 1_500,
            });
            expect(result.ok).toBe(true);
            expect(result.status).toBe('done');
            expect(result.error).toBeNull();
        } finally {
            TaskService.cancel = originalCancel;
        }
    });
});
