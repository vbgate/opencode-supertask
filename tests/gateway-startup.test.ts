import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { spawn, spawnSync } from 'child_process';
import {
    createLockHeartbeatTracker,
    GATEWAY_DASHBOARD_IDLE_TIMEOUT_SECONDS,
    runGatewayMain,
} from '@gateway/index';
import type { GatewayConfig } from '@gateway/config';
import { Scheduler } from '@gateway/scheduler';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirectories: string[] = [];

afterEach(() => {
    for (const directory of tempDirectories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

describe('Gateway startup barrier', () => {
    test('Dashboard 绑定失败时 Worker 不会执行任务，且启动锁会释放', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'supertask-startup-'));
        tempDirectories.push(directory);
        const databasePath = join(directory, 'tasks.db');
        const configPath = join(directory, 'supertask.json');
        const executionMarker = join(directory, 'opencode-executed');
        const fakeOpencode = join(directory, 'opencode');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(executionMarker)}, 'executed');\n`);
        chmodSync(fakeOpencode, 0o755);

        const blocker = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch: () => new Response('occupied'),
        });
        writeFileSync(configPath, JSON.stringify({
            configVersion: 2,
            worker: { pollIntervalMs: 50, heartbeatIntervalMs: 1_000 },
            scheduler: { enabled: false },
            watchdog: {
                heartbeatTimeoutMs: 10_000,
                checkIntervalMs: 1_000,
                cleanupIntervalMs: 60_000,
            },
            dashboard: { enabled: true, port: blocker.port },
        }));

        const environment = {
            ...process.env,
            SUPERTASK_DB_PATH: databasePath,
            SUPERTASK_CONFIG_PATH: configPath,
            SUPERTASK_OPENCODE_BIN: fakeOpencode,
        };
        const seed = spawnSync(process.execPath, ['-e', `
            import { TaskService } from ${JSON.stringify(join(projectRoot, 'src/core/services/task.service.ts'))};
            await TaskService.add({ name: '不得执行', agent: 'test-agent', prompt: 'startup barrier' });
        `], { cwd: projectRoot, env: environment, encoding: 'utf8' });
        expect(seed.status).toBe(0);

        try {
            const gateway = spawn(process.execPath, ['src/gateway/index.ts'], {
                cwd: projectRoot,
                env: environment,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let output = '';
            gateway.stdout.on('data', (chunk) => { output += chunk.toString(); });
            gateway.stderr.on('data', (chunk) => { output += chunk.toString(); });
            const exitCode = await new Promise<number | null>((resolve, reject) => {
                const timeout = setTimeout(() => {
                    gateway.kill('SIGKILL');
                    reject(new Error(`Gateway 未按预期退出：${output}`));
                }, 5_000);
                gateway.once('close', (code) => {
                    clearTimeout(timeout);
                    resolve(code);
                });
            });

            expect(exitCode).toBe(1);
            expect(output).toContain('Gateway startup failed');
            expect(await Bun.file(executionMarker).exists()).toBe(false);

            const sqlite = new Database(databasePath, { readonly: true });
            try {
                const lock = sqlite.query('SELECT count(*) AS count FROM gateway_lock').get() as { count: number };
                const task = sqlite.query('SELECT status FROM tasks').get() as { status: string };
                const runs = sqlite.query('SELECT count(*) AS count FROM task_runs').get() as { count: number };
                expect(lock.count).toBe(0);
                expect(task.status).toBe('pending');
                expect(runs.count).toBe(0);
            } finally {
                sqlite.close();
            }
        } finally {
            blocker.stop(true);
        }
    });

    test('数据库存在失去父任务的孤立 running task_runs 时 Gateway 启动必须失败关闭', async () => {
        const directory = mkdtempSync(join(tmpdir(), 'supertask-startup-orphan-'));
        tempDirectories.push(directory);
        const databasePath = join(directory, 'tasks.db');
        const configPath = join(directory, 'supertask.json');
        const executionMarker = join(directory, 'opencode-executed');
        const fakeOpencode = join(directory, 'opencode');
        writeFileSync(fakeOpencode, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(executionMarker)}, 'executed');\n`);
        chmodSync(fakeOpencode, 0o755);

        writeFileSync(configPath, JSON.stringify({
            configVersion: 2,
            worker: { pollIntervalMs: 50, heartbeatIntervalMs: 1_000 },
            scheduler: { enabled: false },
            watchdog: {
                heartbeatTimeoutMs: 10_000,
                checkIntervalMs: 1_000,
                cleanupIntervalMs: 60_000,
            },
            dashboard: { enabled: false },
        }));

        const environment = {
            ...process.env,
            SUPERTASK_DB_PATH: databasePath,
            SUPERTASK_CONFIG_PATH: configPath,
            SUPERTASK_OPENCODE_BIN: fakeOpencode,
        };
        // 先初始化 schema 与全部 migrations，再模拟历史库中残留的孤立 running task_runs
        const seed = spawnSync(process.execPath, ['-e', `
            import { getSqlite } from ${JSON.stringify(join(projectRoot, 'src/core/db/index.ts'))};
            const sqlite = getSqlite();
            sqlite.exec('PRAGMA foreign_keys = OFF;');
            sqlite.exec("INSERT INTO task_runs (task_id, status, started_at, heartbeat_at) VALUES (999999, 'running', unixepoch(), 1000);");
            sqlite.exec('PRAGMA foreign_keys = ON;');
        `], { cwd: projectRoot, env: environment, encoding: 'utf8' });
        expect(seed.status).toBe(0);

        const gateway = spawn(process.execPath, ['src/gateway/index.ts'], {
            cwd: projectRoot,
            env: environment,
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        gateway.stdout.on('data', (chunk) => { output += chunk.toString(); });
        gateway.stderr.on('data', (chunk) => { output += chunk.toString(); });
        const exitCode = await new Promise<number | null>((resolve, reject) => {
            const timeout = setTimeout(() => {
                gateway.kill('SIGKILL');
                reject(new Error(`Gateway 未按预期失败退出：${output}`));
            }, 5_000);
            gateway.once('close', (code) => {
                clearTimeout(timeout);
                resolve(code);
            });
        });

        expect(exitCode).toBe(1);
        expect(output).toContain('检测到失去父任务的孤立 running 执行记录');
        expect(await Bun.file(executionMarker).exists()).toBe(false);

        const sqlite = new Database(databasePath, { readonly: true });
        try {
            const lock = sqlite.query('SELECT count(*) AS count FROM gateway_lock').get() as { count: number };
            expect(lock.count).toBe(0);
        } finally {
            sqlite.close();
        }
    });

    test('Gateway 内置 Dashboard Bun.serve 配置 idleTimeout >= 60s 避免 SSE 10s 强断', () => {
        expect(GATEWAY_DASHBOARD_IDLE_TIMEOUT_SECONDS).toBeGreaterThanOrEqual(60);
        const gatewaySource = readFileSync(join(projectRoot, 'src/gateway/index.ts'), 'utf8');
        expect(gatewaySource).toContain('idleTimeout: GATEWAY_DASHBOARD_IDLE_TIMEOUT_SECONDS');
    });
});

function createMinimalGatewayConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
    return {
        configVersion: 2,
        worker: {
            maxConcurrency: 2,
            pollIntervalMs: 100,
            heartbeatIntervalMs: 1_000,
            taskTimeoutMs: 60_000,
            shutdownGracePeriodMs: 500,
        },
        scheduler: {
            enabled: false,
            checkIntervalMs: 60_000,
        },
        watchdog: {
            heartbeatTimeoutMs: 60_000,
            checkIntervalMs: 60_000,
            cleanupIntervalMs: 60_000,
            retentionDays: 30,
        },
        dashboard: {
            enabled: false,
            port: 0,
        },
        ...overrides,
    };
}

describe('Gateway 生命周期故障注入（进程内）', () => {
    test('loadConfig 失败时不会占用 gateway_lock（Bug #4a）', async () => {
        let lockAcquired = false;
        await expect(runGatewayMain({
            registerProcessHandlers: false,
            assertIsolationSupported: () => {},
            loadConfig: () => { throw new Error('invalid config json'); },
            acquireLock: () => {
                lockAcquired = true;
                return true;
            },
            exit: () => {},
        })).rejects.toThrow('invalid config json');
        expect(lockAcquired).toBe(false);
    });

    test('acquireLock 失败时立即以退出码 1 退出', async () => {
        const exits: number[] = [];
        await runGatewayMain({
            registerProcessHandlers: false,
            assertIsolationSupported: () => {},
            loadConfig: () => createMinimalGatewayConfig(),
            acquireLock: () => false,
            exit: (code) => { exits.push(code); },
        });
        expect(exits).toEqual([1]);
    });

    test('markGatewayReady 丢锁触发完整回滚、重置中断任务并等待异步 dashboard.stop(true)（Bug #4c）', async () => {
        const events: string[] = [];
        const exits: number[] = [];
        let dashboardStopResolved = false;

        await runGatewayMain({
            registerProcessHandlers: false,
            assertIsolationSupported: () => {},
            loadConfig: () => createMinimalGatewayConfig({ dashboard: { enabled: true, port: 4699 } }),
            acquireLock: () => true,
            releaseLock: () => { events.push('lock.release'); },
            markGatewayNotReady: () => { events.push('lock.notReady'); },
            markGatewayReady: () => { throw new Error('Gateway 在就绪前失去了数据库单实例锁'); },
            assertNoOrphanRunningTaskRuns: () => {},
            resetOrphanRunningToPending: async () => 2,
            resolveBlockedDependencies: async () => 0,
            interruptRun: async (taskId, runId) => {
                events.push(`interrupt:${taskId}:${runId}`);
                return true;
            },
            closeDb: () => {
                // 确认 dashboard.stop(true) 的异步 Promise 已等待完成后才关闭 DB
                expect(dashboardStopResolved).toBe(true);
                events.push('db.close');
            },
            createScheduler: () => ({
                start: async () => { events.push('scheduler.start'); },
                stop: async () => { events.push('scheduler.stop'); },
            }),
            createWatchdog: () => ({
                start: () => { events.push('watchdog.start'); },
                stop: async () => { events.push('watchdog.stop'); },
            }),
            createWorker: () => ({
                start: () => { events.push('worker.start'); },
                stop: async () => {
                    events.push('worker.stop');
                    return [{ taskId: 11, runId: 22 }];
                },
                ownsRun: () => false,
            }),
            startDashboard: async () => ({
                stop: async () => {
                    await Bun.sleep(15);
                    dashboardStopResolved = true;
                    events.push('dashboard.stop');
                },
            }),
            exit: (code) => { exits.push(code); },
        });

        expect(exits).toEqual([1]);
        expect(events).toContain('dashboard.stop');
        expect(events).toContain('scheduler.stop');
        expect(events).toContain('watchdog.stop');
        expect(events).toContain('worker.stop');
        expect(events).toContain('interrupt:11:22');
        expect(events).toContain('lock.release');
        expect(events).toContain('db.close');
        expect(events.indexOf('dashboard.stop')).toBeLessThan(events.indexOf('db.close'));
    });

    test('启动期收到早到 SIGTERM 时跳过 scheduler/worker 启动且不重入 shutdown（Bug #4b）', async () => {
        let controls: { shutdown: (signal: string, exitCode?: number) => Promise<void>; runHeartbeatTick: () => void } | null = null;
        let schedulerStarted = false;
        let workerStarted = false;
        const exits: number[] = [];

        await runGatewayMain({
            registerProcessHandlers: false,
            assertIsolationSupported: () => {},
            loadConfig: () => createMinimalGatewayConfig(),
            acquireLock: () => true,
            releaseLock: () => {},
            markGatewayNotReady: () => {},
            markGatewayReady: () => {},
            assertNoOrphanRunningTaskRuns: () => {},
            resetOrphanRunningToPending: async () => {
                // 在启动异步恢复期间触发 SIGTERM，同时二次调用验证防重入
                await Promise.all([
                    controls!.shutdown('SIGTERM', 0),
                    controls!.shutdown('SIGTERM', 0),
                ]);
                return 0;
            },
            resolveBlockedDependencies: async () => 0,
            closeDb: () => {},
            createScheduler: () => ({
                start: async () => { schedulerStarted = true; },
                stop: async () => {},
            }),
            createWatchdog: () => ({
                start: () => {},
                stop: async () => {},
            }),
            createWorker: () => ({
                start: () => { workerStarted = true; },
                stop: async () => [],
                ownsRun: () => false,
            }),
            exit: (code) => { exits.push(code); },
            onReadyForTest: (ctrl) => { controls = ctrl; },
        });

        expect(schedulerStarted).toBe(false);
        expect(workerStarted).toBe(false);
        expect(exits).toEqual([0]);
    });

    test('Scheduler.start 在 initializeTemplates 期间收到 stop() 不会泄漏 setInterval（Bug #4b）', async () => {
        const cfg = createMinimalGatewayConfig({
            scheduler: { enabled: true, checkIntervalMs: 50 },
        });
        const scheduler = new Scheduler(cfg);
        let releaseInit = () => {};
        const initStarted = new Promise<void>((resolve) => {
            (scheduler as unknown as { initializeTemplates: () => Promise<void> }).initializeTemplates = async () => {
                resolve();
                await new Promise<void>((done) => { releaseInit = done; });
            };
        });

        const startPromise = scheduler.start();
        await initStarted;
        const stopPromise = scheduler.stop();
        releaseInit();
        await Promise.all([startPromise, stopPromise]);

        expect((scheduler as unknown as { timer: unknown }).timer).toBeNull();
    });

    test('心跳更新区分瞬态 SQLITE_BUSY（宽限内允许 2 次重试）与真丢锁立即自停（Bug #5）', async () => {
        // 1) 追踪器纯逻辑边界
        const tracker = createLockHeartbeatTracker({ maxTransientErrors: 2, staleThresholdMs: 30_000, now: 1_000 });
        expect(tracker.record({ status: 'error', error: 'SQLITE_BUSY' }, 11_000)).toBe('retry');
        expect(tracker.record({ status: 'error', error: 'SQLITE_BUSY' }, 21_000)).toBe('retry');
        // 成功一次后重置计数与时间基线
        expect(tracker.record({ status: 'ok' }, 22_000)).toBe('ok');
        expect(tracker.record({ status: 'error', error: 'SQLITE_BUSY' }, 32_000)).toBe('retry');
        expect(tracker.record({ status: 'error', error: 'SQLITE_BUSY' }, 42_000)).toBe('retry');
        // 第 3 次连续瞬态错误触发停机
        expect(tracker.record({ status: 'error', error: 'SQLITE_BUSY' }, 45_000)).toBe('lost');
        // 明确丢锁（changes === 0）零容忍，立即停机
        const freshTracker = createLockHeartbeatTracker({ maxTransientErrors: 2, staleThresholdMs: 30_000, now: 1_000 });
        expect(freshTracker.record({ status: 'lost' }, 2_000)).toBe('lost');
        // 非瞬态致命错误（如锁表消失或库损坏）零容忍，立即判失锁而非继续派发
        const fatalTracker = createLockHeartbeatTracker({ maxTransientErrors: 2, staleThresholdMs: 30_000, now: 1_000 });
        expect(fatalTracker.record({ status: 'error', error: 'no such table: gateway_lock' }, 2_000)).toBe('lost');
        expect(fatalTracker.record({ status: 'error', error: 'database disk image is malformed' }, 3_000)).toBe('lost');

        // 2) 集成到 runGatewayMain：2 次瞬态异常后恢复不自杀，明确 lost 时才停机
        const sequence: Array<{ status: 'ok' | 'lost' | 'error'; error?: string }> = [
            { status: 'error', error: 'SQLITE_BUSY' },
            { status: 'error', error: 'SQLITE_BUSY' },
            { status: 'ok' },
            { status: 'lost' },
        ];
        let tickIdx = 0;
        let controls: { shutdown: (signal: string, exitCode?: number) => Promise<void>; runHeartbeatTick: () => void } | null = null;
        const exits: number[] = [];

        await runGatewayMain({
            registerProcessHandlers: false,
            assertIsolationSupported: () => {},
            loadConfig: () => createMinimalGatewayConfig(),
            acquireLock: () => true,
            releaseLock: () => {},
            updateLockHeartbeatResult: () => sequence[tickIdx++] ?? { status: 'ok' },
            markGatewayNotReady: () => {},
            markGatewayReady: () => {},
            assertNoOrphanRunningTaskRuns: () => {},
            resetOrphanRunningToPending: async () => 0,
            resolveBlockedDependencies: async () => 0,
            closeDb: () => {},
            createScheduler: () => ({ start: async () => {}, stop: async () => {} }),
            createWatchdog: () => ({ start: () => {}, stop: async () => {} }),
            createWorker: () => ({ start: () => {}, stop: async () => [], ownsRun: () => false }),
            exit: (code) => { exits.push(code); },
            onReadyForTest: (ctrl) => { controls = ctrl; },
        });

        controls!.runHeartbeatTick(); // error #1 → retry
        controls!.runHeartbeatTick(); // error #2 → retry
        controls!.runHeartbeatTick(); // ok → reset
        await Bun.sleep(10);
        expect(exits).toEqual([]);

        controls!.runHeartbeatTick(); // lost → shutdown(1)
        await Bun.sleep(20);
        expect(exits).toEqual([1]);
    });
});
