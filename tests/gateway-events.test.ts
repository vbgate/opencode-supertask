import { describe, expect, test } from 'bun:test';
import { GatewayEventBus, type GatewayEvent, type RunFinishedEvent, type RunLogEvent } from '../src/gateway/events';

describe('GatewayEventBus', () => {
    test('广播全局事件并支持 excludeRunLogs 与 types 过滤', () => {
        const bus = new GatewayEventBus();
        const all: GatewayEvent[] = [];
        const noLogs: GatewayEvent[] = [];
        const onlyTasks: GatewayEvent[] = [];

        const u1 = bus.subscribe((e) => all.push(e));
        const u2 = bus.subscribe((e) => noLogs.push(e), { excludeRunLogs: true });
        const u3 = bus.subscribe((e) => onlyTasks.push(e), { types: ['task:changed'] });

        bus.emitTaskChanged({ taskId: 1, status: 'pending', reason: 'add' });
        bus.emitRunStarted({ runId: 10, taskId: 1, model: 'glm-4' });
        bus.emitRunLog(10, 1, 'stdout', 'line-1');
        bus.emitRunFinished({ runId: 10, taskId: 1, status: 'done', taskStatus: 'done' });
        bus.emitTemplateChanged({ templateId: 2, reason: 'trigger' });
        bus.emitHealthChanged({ component: 'worker', healthy: true });

        expect(all.map((e) => e.type)).toEqual([
            'task:changed',
            'run:started',
            'run:log',
            'run:finished',
            'template:changed',
            'health:changed',
        ]);
        expect(noLogs.some((e) => e.type === 'run:log')).toBe(false);
        expect(noLogs.length).toBe(5);
        expect(onlyTasks.length).toBe(1);
        expect(onlyTasks[0].type).toBe('task:changed');

        u1();
        u2();
        u3();
        bus.reset();
    });

    test('单 run 环形缓冲遵守行数与字节上限并支持历史快照 + 增量订阅', () => {
        const bus = new GatewayEventBus(128, 5, 100);
        bus.emitRunStarted({ runId: 7, taskId: 3 });

        for (let i = 1; i <= 8; i += 1) {
            bus.emitRunLog(7, 3, 'stdout', `row-${i}`);
        }

        const live: Array<RunLogEvent | RunFinishedEvent> = [];
        const sub = bus.subscribeRunLog(7, (event) => live.push(event));
        expect(sub.active).toBe(true);
        expect(sub.finished).toBe(false);
        expect(sub.snapshot.map((e) => e.line)).toEqual(['row-4', 'row-5', 'row-6', 'row-7', 'row-8']);

        bus.emitRunLog(7, 3, 'stderr', 'err-9');
        bus.emitRunFinished({ runId: 7, taskId: 3, status: 'failed', taskStatus: 'failed' });

        expect(live.length).toBe(2);
        expect(live[0].type).toBe('run:log');
        expect((live[0] as RunLogEvent).line).toBe('err-9');
        expect(live[1].type).toBe('run:finished');

        const snapAfterFinish = bus.getRunLogSnapshot(7);
        expect(snapAfterFinish?.finished).toBe(true);
        expect(snapAfterFinish?.active).toBe(false);

        sub.unsubscribe();
        bus.reset();
    });

    test('单行超出字节上限时保留尾部不溢出，且订阅者异常不影响其他监听者', () => {
        const bus = new GatewayEventBus(32, 10, 0);
        const received: string[] = [];
        bus.subscribe(() => {
            throw new Error('broken client');
        });
        bus.subscribe((event) => {
            if (event.type === 'run:log') received.push(event.line);
        });

        bus.emitRunStarted({ runId: 9, taskId: 4 });
        bus.emitRunLog(9, 4, 'stdout', 'a'.repeat(100));

        const snap = bus.getRunLogSnapshot(9);
        expect(snap?.lines.length).toBe(1);
        expect(Buffer.byteLength(snap!.lines[0].line, 'utf8')).toBeLessThanOrEqual(32);
        expect(received.length).toBe(1);

        bus.emitRunFinished({ runId: 9, taskId: 4, status: 'done' });
        expect(bus.getRunLogSnapshot(9)).toBeNull();
        bus.reset();
    });

    test('requestWake 触发全部唤醒处理器并隔离单个处理器异常', () => {
        const bus = new GatewayEventBus();
        const reasons: Array<string | undefined> = [];
        bus.registerWakeHandler(() => {
            throw new Error('boom');
        });
        const unsub = bus.registerWakeHandler((reason) => reasons.push(reason));

        bus.requestWake('task-added');
        expect(reasons).toEqual(['task-added']);

        unsub();
        bus.requestWake('after-unsub');
        expect(reasons).toEqual(['task-added']);
        bus.reset();
    });
});
