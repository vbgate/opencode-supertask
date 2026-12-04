import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { setupTestDb } from './helpers/mock-db';
import { TaskTemplateService } from '../src/core/services/task-template.service';
import { TaskService } from '../src/core/services/task.service';
import { Scheduler } from '../src/gateway/scheduler';
import { gatewayEvents } from '../src/gateway/events';
import { DEFAULT_CONFIG, type GatewayConfig } from '../src/gateway/config';

function makeConfig(checkIntervalMs = 20): GatewayConfig {
    return {
        ...DEFAULT_CONFIG,
        scheduler: {
            enabled: true,
            checkIntervalMs,
        },
    };
}

describe('Scheduler', () => {
    beforeEach(() => {
        setupTestDb();
        gatewayEvents.reset();
    });

    afterEach(() => {
        gatewayEvents.reset();
    });

    test('到期模板克隆成功后发布 task:changed / template:changed 并请求立即唤醒 Worker', async () => {
        const events: string[] = [];
        const wakeReasons: Array<string | undefined> = [];
        const unsubEvents = gatewayEvents.subscribe((event) => {
            events.push(event.type);
        });
        const unsubWake = gatewayEvents.registerWakeHandler((reason) => {
            wakeReasons.push(reason);
        });

        await TaskTemplateService.create({
            name: '立即触发的延迟任务',
            agent: 'build',
            prompt: '执行检查',
            cwd: process.cwd(),
            scheduleType: 'delayed',
            runAt: Date.now() - 1_000,
        });

        const scheduler = new Scheduler(makeConfig(15));
        await scheduler.start();
        const deadline = Date.now() + 2_000;
        while (wakeReasons.length === 0 && Date.now() < deadline) {
            await Bun.sleep(10);
        }
        await scheduler.stop();
        unsubEvents();
        unsubWake();

        expect(wakeReasons).toContain('scheduler-clone');
        expect(events).toContain('task:changed');
        expect(events).toContain('template:changed');
        const created = await TaskService.list();
        expect(created.length).toBe(1);
    });

    test('stop() 会等待在途 tick 结束并在循环内及时中止，避免停机后继续访问已关闭 DB', async () => {
        const past = Date.now() - 10_000;
        for (let i = 0; i < 40; i += 1) {
            await TaskTemplateService.create({
                name: `停机竞态模板-${i}`,
                agent: 'build',
                prompt: '测试停机等待',
                cwd: process.cwd(),
                scheduleType: 'delayed',
                runAt: past + i,
            });
        }

        const scheduler = new Scheduler(makeConfig(5));
        await scheduler.start();
        await Bun.sleep(10);
        await scheduler.stop();

        const countRightAfterStop = (await TaskService.list({ limit: 100 })).length;
        await Bun.sleep(30);
        const countLater = (await TaskService.list({ limit: 100 })).length;
        expect(countLater).toBe(countRightAfterStop);
    });
});
