import { TaskService } from '@core/services/task.service';
import { TaskRunService } from '@core/services/task-run.service';
import { spawn, type ChildProcess } from 'child_process';
import type { GatewayConfig } from '@gateway/config';
import type { Task } from '@core/db/schema';
import {
    markGatewayActivity,
    markGatewayFailure,
    markGatewaySuccess,
} from '@gateway/health';
import { gatewayEvents } from '@gateway/events';
import { buildTaskWebhookPayload, dispatchTaskWebhook } from '@gateway/webhook';
import { parseTaskMetadata } from '@core/metadata';
import { interruptOpenCodeServerSession, OpenCodeServerRunner } from './runners/opencode-server';
import type { AgentRunner } from './runners/types';
import {
    inspectSpawnedProcessTreePresence,
    signalRecordedProcessTreeWithResult,
    waitForSpawnedProcessTreeExit,
} from '@core/process-control';
import { fileURLToPath } from 'url';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { randomUUID } from 'crypto';
import {
    drainProofAckForIdentity,
    HTTP_RUNNER_LAUNCH_PROTOCOL,
    isMatchingDrainProof,
    LAUNCH_IDENTITY_ARGUMENT,
    MANAGED_RUN_ENV,
    MANAGED_RUN_ENV_VALUE,
    TOKEN_GUARDIAN_LAUNCH_PROTOCOL,
} from '@core/launch-protocol';
import { sanitizedChildEnv } from '@core/env-sanitize';
import { validateTaskWorkingDirectory } from '@core/task-working-directory';
import { normalizeTaskBatchId } from '@core/task-batch';
import { RunOutput } from './run-output';
import {
    buildOpenCodeRunArgs,
    detectOpenCodeVersion,
    OpenCodeInvocationError,
    openCodeExecutable,
} from '@core/opencode-cli';

const DEFAULT_MAX_OUTPUT_CHARS = 64 * 1024;
const FORBIDDEN_AGENT = 'supertask-runner';

export interface WorkerEngineOptions {
    opencodeBin?: string;
    runner?: AgentRunner;
    maxOutputChars?: number;
    settlementRetryDelaysMs?: number[];
    settlementRetryIntervalMs?: number;
}

interface TaskTermination {
    kind: 'cancel' | 'failure' | 'shutdown';
    message: string;
}

interface RunningTask {
    task: Task;
    runId: number;
    sessionId: string | null;
    launchIdentity: string;
    child: ChildProcess | null;
    runnerAbort?: AbortController;
    runnerDone?: Promise<void>;
    runnerRemoteInterruptFailed?: boolean;
    commandContext: string;
    output: RunOutput;
    timeoutTimer: ReturnType<typeof setTimeout> | null;
    termination: TaskTermination | null;
    terminationPromise: Promise<boolean> | null;
    settlementPromise: Promise<boolean> | null;
    guardianDrained: boolean;
    quarantined: boolean;
    settled: boolean;
}

export interface InterruptedTaskRun {
    taskId: number;
    runId: number;
}

export function runCommandContext(executable: string, args: string[], cwd: string): string {
    return JSON.stringify({
        type: 'supertask_command',
        executable,
        args,
        cwd,
    });
}

export function assertWorkerProcessIsolationSupported(
    platform: NodeJS.Platform = process.platform,
): void {
    if (platform === 'win32') {
        throw new Error(
            'Windows Worker 已安全禁用：当前运行时无法用 Job Object 提供等价的受管进程隔离与排空证明',
        );
    }
}

export class WorkerEngine {
    private activeBatchIds = new Set<string>();
    private runningTasks = new Map<number, RunningTask>();
    private stopped = false;
    private wakePending = false;
    private consecutiveIdlePolls = 0;
    private unsubscribeWake: (() => void) | null = null;
    private pollTimer: ReturnType<typeof setTimeout> | null = null;
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private pollCyclePromise: Promise<void> | null = null;
    private shutdownDeadlineMs: number | null = null;
    private settlementRetryWakeups = new Set<() => void>();
    private cfg: GatewayConfig['worker'];
    private opencodeBin: string;
    private runner: AgentRunner | null;
    private maxOutputChars: number;
    private settlementRetryDelaysMs: number[];
    private settlementRetryIntervalMs: number;

    constructor(cfg: GatewayConfig, options: WorkerEngineOptions = {}) {
        this.cfg = cfg.worker;
        this.opencodeBin = options.opencodeBin ?? openCodeExecutable();
        this.runner = options.runner ?? (
            process.env.SUPERTASK_RUNNER?.trim() === 'opencode-server'
                ? new OpenCodeServerRunner()
                : null
        );
        this.maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
        this.settlementRetryDelaysMs = options.settlementRetryDelaysMs ?? [250, 1_000, 4_000];
        this.settlementRetryIntervalMs = options.settlementRetryIntervalMs ?? 5_000;
    }

    start() {
        assertWorkerProcessIsolationSupported();
        this.stopped = false;
        this.wakePending = false;
        this.consecutiveIdlePolls = 0;
        this.shutdownDeadlineMs = null;
        this.unsubscribeWake?.();
        this.unsubscribeWake = gatewayEvents.registerWakeHandler((reason) => this.wake(reason));
        markGatewayActivity('worker');
        this.poll();
        this.heartbeatTimer = setInterval(() => {
            this.runDetached(this.updateHeartbeats(), 'worker heartbeat cycle failed');
        }, this.cfg.heartbeatIntervalMs);
    }

    wake(_reason?: string) {
        if (this.stopped) return;
        this.consecutiveIdlePolls = 0;
        if (this.pollCyclePromise) {
            this.wakePending = true;
            return;
        }
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }
        this.pollTimer = setTimeout(() => {
            this.pollTimer = null;
            this.poll();
        }, 0);
    }

    async stop(gracePeriodMs = 0): Promise<InterruptedTaskRun[]> {
        this.stopped = true;
        this.wakePending = false;
        this.unsubscribeWake?.();
        this.unsubscribeWake = null;
        this.shutdownDeadlineMs = Date.now() + Math.max(0, gracePeriodMs);
        for (const wake of [...this.settlementRetryWakeups]) wake();
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }

        if (this.pollCyclePromise) await this.pollCyclePromise;

        if (gracePeriodMs > 0 && this.runningTasks.size > 0) {
            const deadline = Date.now() + gracePeriodMs;
            while (
                [...this.runningTasks.values()].some((entry) => !(
                    entry.termination?.kind === 'shutdown'
                    && (!entry.child || entry.child.exitCode !== null || entry.child.signalCode !== null)
                ))
                && Date.now() < deadline
            ) {
                await Bun.sleep(Math.min(50, deadline - Date.now()));
            }
        }

        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }

        const interrupted: InterruptedTaskRun[] = [];
        const entries = [...this.runningTasks.values()];
        await Promise.all(entries.map(async (entry) => {
            if (entry.settled) {
                if (entry.settlementPromise) await entry.settlementPromise;
                return;
            }

            const termination = entry.termination ?? {
                kind: 'shutdown' as const,
                message: 'Gateway shutdown',
            };
            const terminated = await this.terminateEntry(entry, termination);
            if (terminated && termination.kind === 'shutdown') {
                interrupted.push({ taskId: entry.task.id, runId: entry.runId });
            }
        }));
        return interrupted;
    }

    getRunningTaskIds(): number[] {
        return [...this.runningTasks.keys()];
    }

    getRunningCount(): number {
        return this.runningTasks.size;
    }

    ownsRun(taskId: number, runId: number): boolean {
        return this.runningTasks.get(taskId)?.runId === runId;
    }

    private nextPollDelayMs(): number {
        const base = this.cfg.pollIntervalMs;
        if (base < 500 || this.consecutiveIdlePolls <= 1 || this.runningTasks.size > 0) {
            return base;
        }
        const maxIdleMs = Math.max(base, Math.min(base * 2, 2_500));
        const step = Math.min(this.consecutiveIdlePolls - 1, 3);
        return Math.max(base, Math.min(maxIdleMs, Math.round(base * (1 + step * 0.5))));
    }

    private poll() {
        if (this.stopped) return;
        if (this.pollTimer) {
            clearTimeout(this.pollTimer);
            this.pollTimer = null;
        }
        this.wakePending = false;
        markGatewayActivity('worker');

        this.pollCyclePromise = this.tryDispatch()
            .then(({ healthy, dispatched }) => {
                if (dispatched > 0) this.consecutiveIdlePolls = 0;
                else this.consecutiveIdlePolls += 1;
                if (healthy) markGatewaySuccess('worker');
            })
            .catch((err) => {
                this.consecutiveIdlePolls = 0;
                markGatewayFailure('worker', err);
                this.logError('worker poll failed', err);
            })
            .finally(() => {
                this.pollCyclePromise = null;
                if (this.stopped) return;
                if (this.wakePending) {
                    this.wakePending = false;
                    this.pollTimer = setTimeout(() => {
                        this.pollTimer = null;
                        this.poll();
                    }, 0);
                    return;
                }
                this.pollTimer = setTimeout(() => {
                    this.pollTimer = null;
                    this.poll();
                }, this.nextPollDelayMs());
            });
    }

    private async tryDispatch(): Promise<{ healthy: boolean; dispatched: number }> {
        await TaskService.resetOrphanRunningToPending();
        await this.reconcileCancelledTasks();
        await this.reconcileQuarantinedTasks();

        let dispatched = 0;

        // 隔离中的 run 继续占用并发名额、批次和数据库 running 状态，只阻止同批次重入；
        // 其他批次照常调度，Worker 仍在返回值中报告不健康，避免单个遗留进程组冻结整个队列。
        while (!this.stopped && this.runningTasks.size < this.cfg.maxConcurrency) {
            const databaseRunningCount = await TaskService.countRunning();
            if (databaseRunningCount >= this.cfg.maxConcurrency) break;
            // CLI 模式下先确认 OpenCode 二进制可用且版本可识别再抢占任务；Runner 模式直连服务端，不依赖本地 CLI。
            const openCode = this.runner ? null : await detectOpenCodeVersion(this.opencodeBin);
            if (this.stopped) break;

            let task: Task | null;
            try {
                task = await TaskService.claimNext({ excludedBatchIds: [...this.activeBatchIds] });
            } catch (err) {
                this.logError('task claim failed', err);
                throw err;
            }
            if (!task) break;
            if (this.stopped) {
                await TaskService.resetRunningToPending([task.id]);
                break;
            }

            dispatched += 1;
            const batchId = normalizeTaskBatchId(task.batchId);
            if (batchId) this.activeBatchIds.add(batchId);
            gatewayEvents.emitTaskChanged({
                taskId: task.id,
                cwd: task.cwd,
                status: 'running',
                reason: 'task-claimed',
            });

            let runId: number | null = null;
            try {
                const launchIdentity = `gateway-${process.pid}:launch:${randomUUID()}`;
                const run = await TaskRunService.create({
                    taskId: task.id,
                    model: this.resolveModel(task.model),
                    variant: this.resolveVariant(task.variant),
                    status: 'running',
                    workerPid: process.pid,
                    lockedAt: Date.now(),
                    lockedBy: launchIdentity,
                    launchProtocol: this.runner
                        ? (this.runner.name === 'opencode-server' ? HTTP_RUNNER_LAUNCH_PROTOCOL : `runner:${this.runner.name}`)
                        : TOKEN_GUARDIAN_LAUNCH_PROTOCOL,
                });
                runId = run.id;

                if (this.stopped) {
                    await TaskRunService.fail(run.id, 'Gateway shutdown before spawn');
                    await TaskService.resetRunningToPending([task.id]);
                    this.releaseBatch(task);
                    break;
                }

                if (task.agent === FORBIDDEN_AGENT) {
                    const message = `禁止执行递归 Agent: ${FORBIDDEN_AGENT}`;
                    const failed = await TaskService.failRun(task.id, run.id, message, {
                        setDeadLetter: true,
                        onCascadedDeadLetter: (cascaded) => this.notifyCascadedDeadLetters(cascaded),
                    });
                    if (failed) {
                        gatewayEvents.emitTaskChanged({
                            taskId: task.id,
                            cwd: task.cwd,
                            status: failed.status,
                            reason: 'precheck-dead-letter',
                        });
                        void dispatchTaskWebhook(buildTaskWebhookPayload(
                            'task.dead_letter',
                            failed,
                            { id: run.id, sessionId: null, status: 'failed' },
                            message,
                        ));
                    } else {
                        await TaskRunService.fail(run.id, `${message}\n任务状态已被其他操作改变`);
                    }
                    this.releaseBatch(task);
                    continue;
                }

                try {
                    validateTaskWorkingDirectory(task.cwd);
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    const failed = await TaskService.failRun(task.id, run.id, message, {
                        setDeadLetter: true,
                        onCascadedDeadLetter: (cascaded) => this.notifyCascadedDeadLetters(cascaded),
                    });
                    if (failed) {
                        gatewayEvents.emitTaskChanged({
                            taskId: task.id,
                            cwd: task.cwd,
                            status: failed.status,
                            reason: 'precheck-dead-letter',
                        });
                        void dispatchTaskWebhook(buildTaskWebhookPayload(
                            'task.dead_letter',
                            failed,
                            { id: run.id, sessionId: null, status: 'failed' },
                            message,
                        ));
                    } else {
                        await TaskRunService.fail(run.id, `${message}\n任务状态已被其他操作改变`);
                    }
                    this.releaseBatch(task);
                    continue;
                }

                if (this.runner) {
                    this.executeViaRunner(task, run.id, launchIdentity, this.runner);
                    continue;
                }

                let args: string[];
                try {
                    args = buildOpenCodeRunArgs(openCode!.major, {
                        agent: task.agent,
                        model: this.resolveModel(task.model),
                        variant: this.resolveVariant(task.variant),
                        prompt: task.prompt,
                        title: task.name,
                    });
                } catch (error) {
                    if (!(error instanceof OpenCodeInvocationError)) throw error;
                    const message = `${error.message}（OpenCode ${openCode!.version}）`;
                    const failed = await TaskService.failRun(task.id, run.id, message, {
                        setDeadLetter: true,
                        onCascadedDeadLetter: (cascaded) => this.notifyCascadedDeadLetters(cascaded),
                    });
                    if (failed) {
                        gatewayEvents.emitTaskChanged({
                            taskId: task.id,
                            cwd: task.cwd,
                            status: failed.status,
                            reason: 'precheck-dead-letter',
                        });
                        void dispatchTaskWebhook(buildTaskWebhookPayload(
                            'task.dead_letter',
                            failed,
                            { id: run.id, sessionId: null, status: 'failed' },
                            message,
                        ));
                    } else {
                        await TaskRunService.fail(run.id, `${message}\n任务状态已被其他操作改变`);
                    }
                    this.releaseBatch(task);
                    continue;
                }

                await this.spawnTask(task, run.id, launchIdentity, args);
            } catch (err) {
                this.releaseBatch(task);
                const message = `Worker 启动任务失败：${err instanceof Error ? err.message : String(err)}`;
                try {
                    if (runId == null) {
                        await TaskService.fail(task.id, message);
                    } else {
                        const failed = await TaskService.failRun(task.id, runId, message);
                        if (!failed) {
                            await TaskRunService.fail(runId, `${message}\n任务状态已被其他操作改变`);
                        }
                    }
                } catch (failErr) {
                    this.logError('failed to compensate task startup', failErr, task.id);
                }
                this.logError('task dispatch failed', err, task.id);
            }
        }
        return {
            healthy: ![...this.runningTasks.values()].some((entry) => entry.quarantined),
            dispatched,
        };
    }

    private launcherEntry(): string {
        const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
        const moduleDir = dirname(fileURLToPath(import.meta.url));
        const candidates = [
            join(moduleDir, `launcher.${extension}`),
            join(moduleDir, `../worker/launcher.${extension}`),
        ];
        const entry = candidates.find((candidate) => existsSync(candidate));
        if (!entry) throw new Error(`Worker launcher 不存在：${candidates.join(', ')}`);
        return entry;
    }

    private executeViaRunner(
        task: Task,
        runId: number,
        launchIdentity: string,
        runner: AgentRunner,
    ): void {
        const cwd = task.cwd || process.cwd();
        const abortController = new AbortController();
        const model = this.resolveModel(task.model);
        const variant = this.resolveVariant(task.variant);
        const entry: RunningTask = {
            task,
            runId,
            sessionId: null,
            launchIdentity,
            child: null,
            runnerAbort: abortController,
            commandContext: runCommandContext(`runner:${runner.name}`, [task.agent], cwd),
            output: new RunOutput(
                this.maxOutputChars,
                (sessionId) => {
                    entry.sessionId = sessionId;
                    TaskRunService.updateSessionId(runId, sessionId).catch((err) => {
                        this.logError('sessionId update failed', err, task.id);
                    });
                },
                (stream, line) => {
                    gatewayEvents.emitRunLog(runId, task.id, stream, line);
                },
            ),
            timeoutTimer: null,
            termination: null,
            terminationPromise: null,
            settlementPromise: null,
            guardianDrained: true,
            quarantined: false,
            settled: false,
        };
        this.runningTasks.set(task.id, entry);

        gatewayEvents.emitRunStarted({
            runId,
            taskId: task.id,
            cwd: task.cwd,
            model,
            variant,
        });

        const timeoutMs = task.timeoutMs ?? this.cfg.taskTimeoutMs;
        if (timeoutMs > 0) {
            entry.timeoutTimer = setTimeout(() => {
                this.runDetached(
                    this.terminateForFailure(entry, `任务超时（${timeoutMs}ms）`, 'SIGKILL'),
                    'runner timeout termination failed',
                    entry.task.id,
                );
            }, timeoutMs);
            entry.timeoutTimer.unref?.();
        }

        const runnerPromise = runner.execute({
            task,
            runId,
            cwd,
            agent: task.agent,
            model,
            variant,
            prompt: task.prompt,
            title: task.name,
            metadata: parseTaskMetadata(task.metadata),
            signal: abortController.signal,
            onSessionId: (sessionId) => {
                entry.sessionId = sessionId;
                TaskRunService.updateSessionId(runId, sessionId).catch((err) => {
                    this.logError('sessionId update failed', err, task.id);
                });
            },
            onOutputChunk: (chunk) => {
                entry.output.push('stdout', chunk);
            },
        }).then((result) => {
            if (result.remoteInterruptFailed) {
                entry.runnerRemoteInterruptFailed = true;
            }
            if (entry.settled || entry.termination) return;
            if (result.remoteInterruptFailed) {
                // 远端会话中断未能确认，保持隔离并通过复核周期重试中断，防止重试或同批次并发双写。
                this.runDetached(
                    this.terminateForFailure(entry, result.errorMessage || '远端会话中断未确认'),
                    'runner quarantine after unconfirmed interrupt failed',
                    entry.task.id,
                );
                return;
            }
            this.runDetached(
                this.settleEntry(entry, result.ok ? 0 : 1, result.ok ? undefined : (result.errorMessage || 'Runner 执行失败')),
                'runner settlement failed',
                entry.task.id,
            );
        }).catch((error) => {
            if (entry.settled || entry.termination) return;
            const msg = error instanceof Error ? error.message : String(error);
            this.runDetached(
                this.settleEntry(entry, 1, `Runner 执行异常：${msg}`),
                'runner error settlement failed',
                entry.task.id,
            );
        });
        entry.runnerDone = runnerPromise;
    }

    private async spawnTask(task: Task, runId: number, launchIdentity: string, args: string[]): Promise<void> {
        const cwd = task.cwd || process.cwd();

        const childEnv = sanitizedChildEnv(process.env, {
            PWD: cwd,
            [MANAGED_RUN_ENV]: MANAGED_RUN_ENV_VALUE,
        });
        const child = spawn(process.execPath, [
            this.launcherEntry(),
            LAUNCH_IDENTITY_ARGUMENT,
            launchIdentity,
            this.opencodeBin,
            ...args,
        ], {
            cwd,
            env: childEnv,
            stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            detached: process.platform !== 'win32',
        });
        const entry: RunningTask = {
            task,
            runId,
            sessionId: null,
            launchIdentity,
            child,
            commandContext: runCommandContext(this.opencodeBin, args, cwd),
            output: new RunOutput(
                this.maxOutputChars,
                (sessionId) => {
                    entry.sessionId = sessionId;
                    TaskRunService.updateSessionId(runId, sessionId).catch((err) => {
                        this.logError('sessionId update failed', err, task.id);
                    });
                },
                (stream, line) => {
                    gatewayEvents.emitRunLog(runId, task.id, stream, line);
                },
            ),
            timeoutTimer: null,
            termination: null,
            terminationPromise: null,
            settlementPromise: null,
            guardianDrained: false,
            quarantined: false,
            settled: false,
        };
        this.runningTasks.set(task.id, entry);

        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => entry.output.push('stdout', chunk));
        child.stderr?.on('data', (chunk: string) => entry.output.push('stderr', chunk));
        child.on('message', (message: unknown) => {
            if (isMatchingDrainProof(message, entry.launchIdentity)) {
                entry.guardianDrained = true;
                try {
                    child.send(drainProofAckForIdentity(entry.launchIdentity));
                } catch (error) {
                    this.logError('drain proof acknowledgment failed', error, task.id);
                }
            }
        });
        let spawnError: Error | null = null;
        let started = false;
        const spawned = new Promise<void>((resolve, reject) => {
            child.once('spawn', () => {
                started = true;
                resolve();
            });
            // 常驻监听：Bun 在向已退出子进程 send() 时异步触发 'error'。启动后的错误只记录，
            // 不能被当成“无法启动”，也不能因没有监听器而抛出未处理 'error' 终止 Gateway。
            child.on('error', (error) => {
                if (started) {
                    this.logError('launcher process error', error, task.id);
                    return;
                }
                spawnError = error;
                reject(error);
            });
        });
        child.once('close', (code, signal) => {
            this.handleChildClose(entry, code, signal, spawnError);
        });

        try {
            await spawned;
        } catch (error) {
            entry.settled = true;
            this.runningTasks.delete(task.id);
            this.releaseBatch(task);
            throw error;
        }

        const childPid = child.pid;
        if (!childPid) {
            entry.settled = true;
            this.runningTasks.delete(task.id);
            this.releaseBatch(task);
            throw new Error('launcher 未返回 PID');
        }

        let pidRecorded = false;
        try {
            pidRecorded = await TaskRunService.updatePid(
                runId,
                process.pid,
                childPid,
                launchIdentity,
            ) !== null;
        } catch (error) {
            await this.terminateForFailure(
                entry,
                `记录 Worker PID 失败：${error instanceof Error ? error.message : String(error)}`,
            );
            return;
        }
        if (!pidRecorded) {
            await this.terminateForFailure(entry, '记录 Worker PID 失败：run 已不再处于 running 状态');
            return;
        }

        if (this.stopped) {
            entry.termination = { kind: 'shutdown', message: 'Gateway shutdown' };
            try {
                child.stdin?.end();
            } catch {
            }
            return;
        }

        if (!child.stdin) {
            await this.terminateForFailure(entry, '放行 OpenCode 失败：launcher stdin 不可用');
            return;
        }
        gatewayEvents.emitRunStarted({
            runId,
            taskId: task.id,
            cwd: task.cwd,
            model: this.resolveModel(task.model),
            variant: this.resolveVariant(task.variant),
        });
        try {
            await new Promise<void>((resolve, reject) => {
                child.stdin!.end('START\n', (error?: Error | null) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        } catch (error) {
            await this.terminateForFailure(
                entry,
                `放行 OpenCode 失败：${error instanceof Error ? error.message : String(error)}`,
            );
            return;
        }

        if (entry.settled || entry.termination) return;

        const timeoutMs = task.timeoutMs ?? this.cfg.taskTimeoutMs;
        if (timeoutMs > 0) {
            entry.timeoutTimer = setTimeout(() => {
                this.runDetached(
                    this.terminateForFailure(entry, `任务超时（${timeoutMs}ms）`, 'SIGKILL'),
                    'timeout termination failed',
                    entry.task.id,
                );
            }, timeoutMs);
            entry.timeoutTimer.unref?.();
        }
    }

    private handleChildClose(
        entry: RunningTask,
        code: number | null,
        signal: NodeJS.Signals | null,
        spawnError: Error | null,
    ): void {
        if (entry.settled || entry.termination) return;

        if (!entry.guardianDrained) {
            const pid = entry.child?.pid;
            const presence = pid == null
                ? spawnError == null ? 'unknown' : 'not-running'
                : inspectSpawnedProcessTreePresence(pid);
            const message = 'guardian 未提供受管进程组排空证明';
            if (presence !== 'not-running') {
                if (entry.timeoutTimer) {
                    clearTimeout(entry.timeoutTimer);
                    entry.timeoutTimer = null;
                }
                entry.termination = { kind: 'failure', message };
                entry.quarantined = true;
                markGatewayFailure(
                    'worker',
                    new Error(`${message}；任务 #${entry.task.id} 保持隔离`),
                );
                return;
            }
            this.runDetached(
                this.settleEntry(entry, null, message),
                'task settlement failed',
                entry.task.id,
            );
            return;
        }

        const pid = entry.child?.pid;
        if (pid != null && inspectSpawnedProcessTreePresence(pid) !== 'not-running') {
            if (entry.timeoutTimer) {
                clearTimeout(entry.timeoutTimer);
                entry.timeoutTimer = null;
            }
            const message = 'guardian 退出后受管进程组仍存活或状态不明';
            entry.guardianDrained = false;
            entry.termination = { kind: 'failure', message };
            entry.quarantined = true;
            markGatewayFailure(
                'worker',
                new Error(`${message}；任务 #${entry.task.id} 保持隔离`),
            );
            return;
        }

        const failure = code === 0
            ? undefined
            : `${spawnError ? '无法启动 opencode' : 'opencode 退出码'} ${spawnError?.message ?? code ?? 'null'}${signal ? `，信号 ${signal}` : ''}`
                + `（agent=${entry.task.agent}，model=${this.resolveModel(entry.task.model) ?? 'Agent/默认配置'}，variant=${this.resolveVariant(entry.task.variant) ?? 'Agent/模型默认配置'}，cwd=${entry.task.cwd ?? process.cwd()}）`;
        this.runDetached(
            this.settleEntry(entry, code, failure),
            'task settlement failed',
            entry.task.id,
        );
    }

    private settleEntry(
        entry: RunningTask,
        code: number | null,
        failure?: string,
    ): Promise<boolean> {
        if (entry.settlementPromise) return entry.settlementPromise;
        if (entry.settled) return Promise.resolve(false);
        entry.settled = true;
        if (entry.timeoutTimer) {
            clearTimeout(entry.timeoutTimer);
            entry.timeoutTimer = null;
        }

        const settlement = this.commitEntryWithRetry(entry, code, failure)
            .finally(() => {
                this.runningTasks.delete(entry.task.id);
                this.releaseBatch(entry.task);
                if (!this.stopped) this.wake('task-settled');
            });
        entry.settlementPromise = settlement;
        return settlement;
    }

    private async commitEntryWithRetry(
        entry: RunningTask,
        code: number | null,
        failure?: string,
    ): Promise<boolean> {
        for (let attempt = 0; ; attempt += 1) {
            try {
                await this.commitEntry(entry, code, failure);
                return true;
            } catch (error) {
                markGatewayFailure('worker', error);
                const shortRetryDelayMs = this.settlementRetryDelaysMs[attempt];
                let retryDelayMs = shortRetryDelayMs ?? this.settlementRetryIntervalMs;
                if (this.stopped) {
                    const remainingMs = Math.max(0, (this.shutdownDeadlineMs ?? 0) - Date.now());
                    if (remainingMs === 0) return false;
                    retryDelayMs = Math.min(retryDelayMs, remainingMs);
                }
                this.logError(
                    `task settlement failed; retrying in ${retryDelayMs}ms`,
                    error,
                    entry.task.id,
                );
                await this.waitForSettlementRetry(retryDelayMs);
            }
        }
    }

    private waitForSettlementRetry(delayMs: number): Promise<void> {
        return new Promise((resolve) => {
            let timer: ReturnType<typeof setTimeout>;
            const finish = () => {
                clearTimeout(timer);
                this.settlementRetryWakeups.delete(finish);
                resolve();
            };
            timer = setTimeout(finish, delayMs);
            this.settlementRetryWakeups.add(finish);
        });
    }

    private async commitEntry(
        entry: RunningTask,
        code: number | null,
        failure?: string,
    ): Promise<void> {
        const termination = entry.termination;
        if (termination?.kind === 'shutdown') return;

        if (termination?.kind === 'cancel') {
            const output = this.outputWithCommand(entry);
            const log = `${termination.message}${output ? `\n${output}` : ''}`;
            await TaskRunService.fail(entry.runId, log);
            gatewayEvents.emitRunFinished({
                runId: entry.runId,
                taskId: entry.task.id,
                status: 'failed',
                taskStatus: 'cancelled',
                cwd: entry.task.cwd,
            });
            gatewayEvents.emitTaskChanged({
                taskId: entry.task.id,
                cwd: entry.task.cwd,
                status: 'cancelled',
                reason: 'run-cancelled',
            });
            void dispatchTaskWebhook(buildTaskWebhookPayload(
                'task.cancelled',
                { ...entry.task, status: 'cancelled', finishedAt: new Date(), resultLog: log },
                { id: entry.runId, sessionId: entry.sessionId, status: 'failed' },
                log,
            ));
            console.log(JSON.stringify({
                ts: new Date().toISOString(),
                level: 'info',
                msg: 'running task cancelled',
                taskId: entry.task.id,
            }));
            return;
        }

        const currentRun = await TaskRunService.getById(entry.runId);
        if (!currentRun || currentRun.status !== 'running') return;

        const output = this.outputWithCommand(entry);
        const log = failure
            ? `${failure}${output ? `\n${output}` : ''}`
            : output;

        if (code === 0 && !failure) {
            const completed = await TaskService.completeRun(entry.task.id, entry.runId, log);
            if (completed) {
                gatewayEvents.emitRunFinished({
                    runId: entry.runId,
                    taskId: entry.task.id,
                    status: 'done',
                    taskStatus: 'done',
                    cwd: entry.task.cwd,
                });
                gatewayEvents.emitTaskChanged({
                    taskId: entry.task.id,
                    cwd: entry.task.cwd,
                    status: 'done',
                    reason: 'run-done',
                });
                void dispatchTaskWebhook(buildTaskWebhookPayload(
                    'task.done',
                    { ...entry.task, status: 'done', finishedAt: new Date(), resultLog: log },
                    { id: entry.runId, sessionId: entry.sessionId, status: 'done' },
                    log,
                ));
                console.log(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'info',
                    msg: 'task done',
                    taskId: entry.task.id,
                }));
                return;
            }

            await TaskRunService.fail(entry.runId, '任务或执行记录状态已被其他操作改变');
            gatewayEvents.emitRunFinished({
                runId: entry.runId,
                taskId: entry.task.id,
                status: 'failed',
                cwd: entry.task.cwd,
            });
            return;
        }

        const failed = await TaskService.failRun(entry.task.id, entry.runId, log, {
            onCascadedDeadLetter: (cascaded) => this.notifyCascadedDeadLetters(cascaded),
        });
        if (!failed) {
            await TaskRunService.fail(
                entry.runId,
                `${log}${log ? '\n' : ''}任务状态已被其他操作改变`,
            );
            this.logError('task failure state transition rejected', failure ?? 'unknown failure', entry.task.id);
            gatewayEvents.emitRunFinished({
                runId: entry.runId,
                taskId: entry.task.id,
                status: 'failed',
                cwd: entry.task.cwd,
            });
            return;
        }
        gatewayEvents.emitRunFinished({
            runId: entry.runId,
            taskId: entry.task.id,
            status: 'failed',
            taskStatus: failed.status,
            cwd: entry.task.cwd,
        });
        gatewayEvents.emitTaskChanged({
            taskId: entry.task.id,
            cwd: entry.task.cwd,
            status: failed.status,
            reason: 'run-failed',
        });
        const webhookEvent = failed.status === 'dead_letter' ? 'task.dead_letter' : 'task.failed';
        void dispatchTaskWebhook(buildTaskWebhookPayload(
            webhookEvent,
            { ...entry.task, status: failed.status, finishedAt: new Date(), resultLog: log },
            { id: entry.runId, sessionId: entry.sessionId, status: 'failed' },
            log,
        ));
        console.error(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'error',
            msg: 'task failed',
            taskId: entry.task.id,
            error: failure,
        }));
    }

    private async reconcileCancelledTasks() {
        for (const entry of [...this.runningTasks.values()]) {
            try {
                const task = await TaskService.getById(entry.task.id);
                if (task?.status === 'cancelled') await this.cancelEntry(entry);
            } catch (err) {
                this.logError('cancel reconciliation failed', err, entry.task.id);
            }
        }
    }

    private async reconcileQuarantinedTasks() {
        for (const entry of [...this.runningTasks.values()]) {
            if (!entry.quarantined || !entry.termination) continue;
            await this.terminateEntry(entry, entry.termination);
        }
    }

    private async cancelEntry(entry: RunningTask) {
        await this.terminateEntry(entry, { kind: 'cancel', message: '任务已取消' });
    }

    private async updateHeartbeats() {
        for (const entry of this.runningTasks.values()) {
            if (entry.quarantined) continue;
            try {
                await TaskRunService.heartbeat(entry.runId);
            } catch (err) {
                this.logError('heartbeat update failed', err, entry.task.id);
            }
        }
    }

    private async terminateForFailure(
        entry: RunningTask,
        message: string,
        initialSignal: NodeJS.Signals = 'SIGTERM',
    ): Promise<boolean> {
        return this.terminateEntry(entry, { kind: 'failure', message }, initialSignal);
    }

    private terminateEntry(
        entry: RunningTask,
        termination: TaskTermination,
        initialSignal: NodeJS.Signals = 'SIGTERM',
    ): Promise<boolean> {
        if (entry.terminationPromise) return entry.terminationPromise;
        if (entry.settled) return entry.settlementPromise ?? Promise.resolve(false);

        entry.termination ??= termination;
        if (entry.timeoutTimer) {
            clearTimeout(entry.timeoutTimer);
            entry.timeoutTimer = null;
        }
        entry.quarantined = true;

        const terminationPromise = this.completeTermination(entry, initialSignal)
            .finally(() => {
                if (!entry.settled && entry.terminationPromise === terminationPromise) {
                    entry.terminationPromise = null;
                }
            });
        entry.terminationPromise = terminationPromise;
        return terminationPromise;
    }

    private async completeTermination(
        entry: RunningTask,
        initialSignal: NodeJS.Signals,
    ): Promise<boolean> {
        const termination = entry.termination;
        if (!termination) return false;

        try {
            const exited = await this.killEntry(entry, initialSignal);
            if (!exited) {
                markGatewayFailure(
                    'worker',
                    new Error(`${termination.message}；任务 #${entry.task.id} 的进程无法确认退出`),
                );
                return false;
            }
            entry.quarantined = false;
            return await this.settleEntry(
                entry,
                null,
                termination.kind === 'failure' ? termination.message : undefined,
            );
        } catch (error) {
            markGatewayFailure('worker', error);
            this.logError('task termination failed', error, entry.task.id);
            return false;
        }
    }

    private async killEntry(
        entry: RunningTask,
        initialSignal: NodeJS.Signals = 'SIGTERM',
    ): Promise<boolean> {
        if (entry.runnerAbort) {
            entry.runnerAbort.abort();
            if (entry.runnerDone) {
                let exited = false;
                await Promise.race([
                    entry.runnerDone.then(() => { exited = true; }, () => { exited = true; }),
                    new Promise((resolve) => setTimeout(resolve, 5_000)),
                ]);
                if (!exited) return false;
            }
            if (entry.runnerRemoteInterruptFailed && entry.sessionId && this.runner?.name === 'opencode-server') {
                const outcome = await interruptOpenCodeServerSession(entry.sessionId);
                if (outcome === 'failed') return false;
                entry.runnerRemoteInterruptFailed = false;
            }
            return true;
        }
        if (!entry.child) return true;
        const pid = entry.child.pid;
        // 只有绑定当前 run 身份的独立 IPC 证明且内核确认进程组不存在时，才可直接视为排空。
        if (entry.guardianDrained
            && (entry.child.exitCode !== null || entry.child.signalCode !== null)
            && (!pid || inspectSpawnedProcessTreePresence(pid) === 'not-running')) return true;
        if (!pid) return false;

        const initialResult = this.signalEntry(entry, initialSignal);
        if (initialResult === 'not-running') return true;
        if (initialResult !== 'signalled') return false;
        if (await waitForSpawnedProcessTreeExit(pid, 2_500)) return true;
        if (initialSignal === 'SIGKILL') return false;
        if (entry.guardianDrained
            && (entry.child.exitCode !== null || entry.child.signalCode !== null)
            && inspectSpawnedProcessTreePresence(pid) === 'not-running') return true;

        const forcedResult = this.signalEntry(entry, 'SIGKILL');
        if (forcedResult === 'not-running') return true;
        if (forcedResult !== 'signalled') return false;
        return waitForSpawnedProcessTreeExit(pid, 2_500);
    }

    private signalEntry(entry: RunningTask, signal: NodeJS.Signals) {
        const pid = entry.child?.pid;
        if (!pid) return 'not-running' as const;

        return signalRecordedProcessTreeWithResult(
            pid,
            signal,
            this.opencodeBin,
            TOKEN_GUARDIAN_LAUNCH_PROTOCOL,
            entry.launchIdentity,
        );
    }

    private notifyCascadedDeadLetters(cascaded: Task[]) {
        for (const dependent of cascaded) {
            gatewayEvents.emitTaskChanged({
                taskId: dependent.id,
                cwd: dependent.cwd,
                status: dependent.status,
                reason: 'dependency-dead-letter',
            });
            void dispatchTaskWebhook(buildTaskWebhookPayload(
                'task.dead_letter',
                dependent,
                { id: null, sessionId: null, status: 'failed' },
                dependent.resultLog ?? undefined,
            ));
        }
    }

    private releaseBatch(task: Task) {
        const batchId = normalizeTaskBatchId(task.batchId);
        if (batchId) this.activeBatchIds.delete(batchId);
    }

    private outputWithCommand(entry: RunningTask): string {
        entry.output.flush();
        const output = entry.output.text().trim();
        return `${entry.commandContext}${output ? `\n${output}` : ''}`;
    }

    private resolveModel(taskModel: string | null): string | null {
        const normalized = taskModel?.trim();
        if (!normalized || normalized === 'default') return null;
        return normalized;
    }

    private resolveVariant(taskVariant: string | null): string | null {
        return taskVariant?.trim() || null;
    }

    private runDetached(operation: Promise<unknown>, message: string, taskId?: number): void {
        operation.catch((error) => {
            markGatewayFailure('worker', error);
            this.logError(message, error, taskId);
        });
    }

    private logError(message: string, error: unknown, taskId?: number) {
        console.error(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'error',
            msg: message,
            taskId,
            error: error instanceof Error ? error.message : String(error),
        }));
    }
}
