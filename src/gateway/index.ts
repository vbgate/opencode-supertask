import { sqlite, closeDb } from '@core/db';
import { loadConfig, type GatewayConfig } from './config';
import { WorkerEngine, assertWorkerProcessIsolationSupported } from '@worker/index';
import { Watchdog } from './watchdog';
import { Scheduler } from './scheduler';
import { TaskService } from '@core/services/task.service';
import { initializeGatewayHealth, resetGatewayHealth } from './health';
import { gatewayEvents } from './events';
import { drainPendingWebhooks } from './webhook';
import { identifyGatewayProcess, isProcessAlive } from '@core/process-control';
import { getPackageVersion } from '@core/package-version';

const STALE_THRESHOLD_MS = 30_000;
const MAX_TRANSIENT_HEARTBEAT_ERRORS = 2;
export const GATEWAY_DASHBOARD_IDLE_TIMEOUT_SECONDS = 60;

export type LockHeartbeatStatus = 'ok' | 'lost' | 'error';

export interface LockHeartbeatResult {
    status: LockHeartbeatStatus;
    error?: string;
}

export function assertNoOrphanRunningTaskRuns(): void {
    const orphanRunningRun = sqlite.query(
        "SELECT 1 AS found FROM task_runs AS r LEFT JOIN tasks AS t ON t.id = r.task_id WHERE r.status = 'running' AND t.id IS NULL LIMIT 1",
    ).get() as { found: number } | null;
    if (orphanRunningRun) {
        throw new Error('检测到失去父任务的孤立 running 执行记录，请先修复数据库再启动 Gateway');
    }
}

export interface GatewayShutdownFailure {
    step: string;
    error: string;
}

export async function runGatewayShutdownStep(
    failures: GatewayShutdownFailure[],
    step: string,
    operation: () => void | Promise<void>,
): Promise<void> {
    try {
        await operation();
    } catch (error) {
        failures.push({
            step,
            error: error instanceof Error ? error.message : String(error),
        });
    }
}

export function resolveGatewayShutdownExitCode(
    requestedExitCode: number,
    failures: GatewayShutdownFailure[],
): number {
    return failures.length > 0 ? 1 : requestedExitCode;
}

export function acquireLock(): boolean {
    const now = Date.now();
    const pid = process.pid;

    try {
        sqlite.exec('BEGIN IMMEDIATE');

        const existing = sqlite.prepare('SELECT id, pid, heartbeat_at FROM gateway_lock WHERE id = 1').get() as {
            id: number;
            pid: number;
            heartbeat_at: number;
        } | undefined;

        if (existing) {
            const lockHolderAlive = existing.pid !== pid && isProcessAlive(existing.pid);
            if (lockHolderAlive) {
                const identity = identifyGatewayProcess(existing.pid);
                const lockIsFresh = now - existing.heartbeat_at < STALE_THRESHOLD_MS;
                if (lockIsFresh || identity !== 'mismatch') {
                    sqlite.exec('ROLLBACK');
                    console.error(JSON.stringify({
                        ts: new Date().toISOString(),
                        level: 'fatal',
                        msg: 'another Gateway instance is already running',
                        existingPid: existing.pid,
                        identity,
                    }));
                    return false;
                }

                console.warn(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'taking over stale Gateway lock from a reused PID',
                    existingPid: existing.pid,
                }));
            }

            sqlite.exec('DELETE FROM gateway_lock WHERE id = 1');
        }

        sqlite.exec(
            'INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at) VALUES (1, ?, ?, ?, NULL)',
            [pid, now, now],
        );
        sqlite.exec('COMMIT');
        return true;
    } catch (err) {
        try { sqlite.exec('ROLLBACK'); } catch {}
        console.error(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'fatal',
            msg: 'failed to acquire lock',
            error: err instanceof Error ? err.message : String(err),
        }));
        return false;
    }
}

export function releaseLock() {
    try {
        sqlite.exec('DELETE FROM gateway_lock WHERE pid = ?', [process.pid]);
    } catch {}
}

export function updateLockHeartbeatResult(): LockHeartbeatResult {
    try {
        const result = sqlite.query(
            'UPDATE gateway_lock SET heartbeat_at = ? WHERE id = 1 AND pid = ?',
        ).run(Date.now(), process.pid);
        return result.changes === 1 ? { status: 'ok' } : { status: 'lost' };
    } catch (error) {
        return {
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

export function updateLockHeartbeat(): boolean {
    return updateLockHeartbeatResult().status === 'ok';
}

export interface LockHeartbeatTracker {
    record(result: LockHeartbeatResult, now?: number): 'ok' | 'retry' | 'lost';
}

const TRANSIENT_LOCK_HEARTBEAT_ERROR_PATTERN = /\b(SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked|database table is locked/i;

export function isTransientLockHeartbeatError(error?: string): boolean {
    return typeof error === 'string' && TRANSIENT_LOCK_HEARTBEAT_ERROR_PATTERN.test(error);
}

export function createLockHeartbeatTracker(
    options: {
        maxTransientErrors?: number;
        staleThresholdMs?: number;
        now?: number;
    } = {},
): LockHeartbeatTracker {
    const maxTransientErrors = options.maxTransientErrors ?? MAX_TRANSIENT_HEARTBEAT_ERRORS;
    const staleThresholdMs = options.staleThresholdMs ?? STALE_THRESHOLD_MS;
    let consecutiveTransientErrors = 0;
    let lastOkAt = options.now ?? Date.now();

    return {
        record(result: LockHeartbeatResult, now = Date.now()): 'ok' | 'retry' | 'lost' {
            if (result.status === 'ok') {
                consecutiveTransientErrors = 0;
                lastOkAt = now;
                return 'ok';
            }
            if (result.status === 'lost') {
                return 'lost';
            }
            if (!isTransientLockHeartbeatError(result.error)) {
                return 'lost';
            }
            consecutiveTransientErrors += 1;
            if (consecutiveTransientErrors <= maxTransientErrors && now - lastOkAt < staleThresholdMs) {
                return 'retry';
            }
            return 'lost';
        },
    };
}

function markGatewayReady() {
    const now = Date.now();
    const result = sqlite.query(
        'UPDATE gateway_lock SET heartbeat_at = ?, ready_at = ?, version = ? WHERE id = 1 AND pid = ?',
    ).run(now, now, getPackageVersion(), process.pid);
    if (result.changes !== 1) {
        throw new Error('Gateway 在就绪前失去了数据库单实例锁');
    }
}

function markGatewayNotReady() {
    try {
        sqlite.exec('UPDATE gateway_lock SET ready_at = NULL WHERE pid = ?', [process.pid]);
    } catch {}
}

export interface GatewayDashboardServer {
    stop(closeActiveConnections?: boolean): void | Promise<void>;
}

export interface GatewayRuntimeDeps {
    assertIsolationSupported?: () => void;
    loadConfig?: () => GatewayConfig;
    acquireLock?: () => boolean;
    releaseLock?: () => void;
    updateLockHeartbeatResult?: () => LockHeartbeatResult;
    markGatewayReady?: () => void;
    markGatewayNotReady?: () => void;
    assertNoOrphanRunningTaskRuns?: () => void;
    resetOrphanRunningToPending?: () => Promise<number>;
    resolveBlockedDependencies?: () => Promise<number>;
    interruptRun?: (taskId: number, runId: number, reason: string) => Promise<boolean>;
    closeDb?: () => void;
    createWorker?: (cfg: GatewayConfig) => Pick<WorkerEngine, 'start' | 'stop' | 'ownsRun'>;
    createWatchdog?: (
        cfg: GatewayConfig,
        ownsRun: (taskId: number, runId: number) => boolean,
    ) => Pick<Watchdog, 'start' | 'stop'>;
    createScheduler?: (cfg: GatewayConfig) => Pick<Scheduler, 'start' | 'stop'>;
    startDashboard?: (cfg: GatewayConfig) => Promise<GatewayDashboardServer>;
    heartbeatIntervalMs?: number;
    registerProcessHandlers?: boolean;
    exit?: (code: number) => void;
    onReadyForTest?: (controls: {
        shutdown: (signal: string, exitCode?: number) => Promise<void>;
        runHeartbeatTick: () => void;
    }) => void;
}

export async function runGatewayMain(deps: GatewayRuntimeDeps = {}): Promise<void> {
    const assertIsolation = deps.assertIsolationSupported ?? assertWorkerProcessIsolationSupported;
    const loadGatewayConfig = deps.loadConfig ?? loadConfig;
    const acquireGatewayLock = deps.acquireLock ?? acquireLock;
    const releaseGatewayLock = deps.releaseLock ?? releaseLock;
    const checkLockHeartbeat = deps.updateLockHeartbeatResult ?? updateLockHeartbeatResult;
    const markReady = deps.markGatewayReady ?? markGatewayReady;
    const markNotReady = deps.markGatewayNotReady ?? markGatewayNotReady;
    const checkOrphanRuns = deps.assertNoOrphanRunningTaskRuns ?? assertNoOrphanRunningTaskRuns;
    const resetOrphans = deps.resetOrphanRunningToPending ?? (() => TaskService.resetOrphanRunningToPending());
    const resolveDeps = deps.resolveBlockedDependencies ?? (() => TaskService.resolveBlockedDependencies());
    const interruptRun = deps.interruptRun ?? ((taskId, runId, reason) => TaskService.interruptRun(taskId, runId, reason));
    const closeDatabase = deps.closeDb ?? closeDb;
    const createWorker = deps.createWorker ?? ((cfg) => new WorkerEngine(cfg));
    const createWatchdog = deps.createWatchdog ?? ((cfg, ownsRun) => new Watchdog(cfg, ownsRun));
    const createScheduler = deps.createScheduler ?? ((cfg) => new Scheduler(cfg));
    const exitProcess = deps.exit ?? ((code: number) => { process.exit(code); });
    const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 10_000;
    const registerProcessHandlers = deps.registerProcessHandlers ?? true;

    console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'SuperTask Gateway starting', pid: process.pid }));

    assertIsolation();
    // 配置校验必须在占锁前执行，防止非法配置抛错时泄漏 gateway_lock。
    const cfg = loadGatewayConfig();

    if (!acquireGatewayLock()) {
        exitProcess(1);
        return;
    }

    const worker = createWorker(cfg);
    const watchdog = createWatchdog(cfg, (taskId, runId) => worker.ownsRun(taskId, runId));
    const scheduler = createScheduler(cfg);
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let dashboardServer: GatewayDashboardServer | null = null;
    let shuttingDown = false;
    const heartbeatTracker = createLockHeartbeatTracker();

    const shutdown = async (signal: string, exitCode = 0) => {
        if (shuttingDown) return;
        shuttingDown = true;
        const failures: GatewayShutdownFailure[] = [];

        try {
            console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: `received ${signal}, shutting down...` }));

            if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = null;
            }
            markNotReady();
            await runGatewayShutdownStep(failures, 'dashboard.stop', () => {
                const server = dashboardServer;
                dashboardServer = null;
                return server?.stop(true);
            });
            await runGatewayShutdownStep(failures, 'scheduler.stop', () => scheduler.stop());
            await runGatewayShutdownStep(failures, 'watchdog.stop', () => watchdog.stop());

            let interruptedRuns: Awaited<ReturnType<WorkerEngine['stop']>> = [];
            await runGatewayShutdownStep(failures, 'worker.stop', async () => {
                interruptedRuns = await worker.stop(cfg.worker.shutdownGracePeriodMs);
            });

            let resetCount = 0;
            for (const run of interruptedRuns) {
                await runGatewayShutdownStep(
                    failures,
                    `task.interrupt:${run.taskId}:${run.runId}`,
                    async () => {
                        if (await interruptRun(
                            run.taskId,
                            run.runId,
                            'Gateway shutdown after child exit',
                        )) {
                            resetCount += 1;
                        }
                    },
                );
            }
            if (resetCount > 0) {
                console.log(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'info',
                    msg: 'reset confirmed interrupted tasks to pending',
                    count: resetCount,
                }));
            }

            await runGatewayShutdownStep(failures, 'webhooks.drain', () => drainPendingWebhooks(3_000));
            await runGatewayShutdownStep(failures, 'lock.release', () => releaseGatewayLock());
            await runGatewayShutdownStep(failures, 'events.reset', () => gatewayEvents.reset());
            await runGatewayShutdownStep(failures, 'health.reset', () => resetGatewayHealth());
            await runGatewayShutdownStep(failures, 'database.close', () => closeDatabase());

            if (failures.length > 0) {
                console.error(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'error',
                    msg: 'Gateway stopped with shutdown failures',
                    failures,
                }));
            } else {
                console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'Gateway stopped' }));
            }
        } finally {
            exitProcess(resolveGatewayShutdownExitCode(exitCode, failures));
        }
    };

    const onSigterm = () => { void shutdown('SIGTERM'); };
    const onSigint = () => { void shutdown('SIGINT'); };
    const onUncaughtException = (err: Error) => {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'fatal', msg: 'uncaughtException', error: err.message, stack: err.stack }));
        void shutdown('uncaughtException', 1);
    };
    const onUnhandledRejection = (reason: unknown) => {
        console.error(JSON.stringify({ ts: new Date().toISOString(), level: 'fatal', msg: 'unhandledRejection', reason: String(reason) }));
        void shutdown('unhandledRejection', 1);
    };

    if (registerProcessHandlers) {
        process.on('SIGTERM', onSigterm);
        process.on('SIGINT', onSigint);
        process.on('uncaughtException', onUncaughtException);
        process.on('unhandledRejection', onUnhandledRejection);
    }

    const runHeartbeatTick = () => {
        const result = checkLockHeartbeat();
        const decision = heartbeatTracker.record(result);
        if (decision === 'ok') return;
        if (decision === 'retry') {
            console.warn(JSON.stringify({
                ts: new Date().toISOString(),
                level: 'warn',
                msg: 'transient database lock heartbeat error, will retry within stale threshold',
                pid: process.pid,
                error: result.error,
            }));
            return;
        }
        console.error(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'fatal',
            msg: 'Gateway lost its database lock and will stop',
            pid: process.pid,
            error: result.error,
        }));
        void shutdown('database lock lost', 1);
    };

    heartbeatTimer = setInterval(runHeartbeatTick, heartbeatIntervalMs);
    heartbeatTimer.unref();

    deps.onReadyForTest?.({ shutdown, runHeartbeatTick });

    try {
        checkOrphanRuns();
        const recoveredOrphans = await resetOrphans();
        if (shuttingDown) return;
        if (recoveredOrphans > 0) {
            console.log(JSON.stringify({
                ts: new Date().toISOString(),
                level: 'warn',
                msg: 'reset orphan running tasks to pending',
                count: recoveredOrphans,
            }));
        }
        await resolveDeps();
        if (shuttingDown) return;

        initializeGatewayHealth({
            workerMaxConcurrency: cfg.worker.maxConcurrency,
            workerPollIntervalMs: cfg.worker.pollIntervalMs,
            schedulerEnabled: cfg.scheduler.enabled,
            schedulerCheckIntervalMs: cfg.scheduler.checkIntervalMs,
            watchdogCheckIntervalMs: cfg.watchdog.checkIntervalMs,
            watchdogCleanupIntervalMs: cfg.watchdog.cleanupIntervalMs,
        });

        await scheduler.start();
        if (shuttingDown) return;

        if (cfg.dashboard.enabled) {
            if (deps.startDashboard) {
                dashboardServer = await deps.startDashboard(cfg);
            } else {
                const { dashboardApp, setDashboardRuntimeConfig } = await import('@web/index');
                if (shuttingDown) return;
                setDashboardRuntimeConfig(cfg);
                dashboardServer = Bun.serve({
                    hostname: '127.0.0.1',
                    port: cfg.dashboard.port,
                    fetch: dashboardApp.fetch,
                    idleTimeout: GATEWAY_DASHBOARD_IDLE_TIMEOUT_SECONDS,
                });
            }
            if (shuttingDown) {
                await dashboardServer?.stop(true);
                dashboardServer = null;
                return;
            }
            console.log(JSON.stringify({
                ts: new Date().toISOString(),
                level: 'info',
                msg: 'Dashboard started',
                url: `http://localhost:${cfg.dashboard.port}`,
            }));
        }

        if (shuttingDown) return;
        watchdog.start();
        worker.start();
        markReady();

        console.log(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'info',
            msg: 'Gateway started',
            maxConcurrency: cfg.worker.maxConcurrency,
            schedulerEnabled: cfg.scheduler.enabled,
        }));
    } catch (error) {
        console.error(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'fatal',
            msg: 'Gateway startup failed',
            error: error instanceof Error ? error.message : String(error),
        }));
        await shutdown('startup failure', 1);
    }
}

async function main() {
    await runGatewayMain();
}

export { main };

if (import.meta.main) {
    main();
}
