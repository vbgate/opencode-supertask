import { openCodeExecutable } from '@core/opencode-cli';
import { TaskRunService } from '@core/services/task-run.service';
import { TaskService } from '@core/services/task.service';
import {
    inspectSpawnedProcessTreePresence,
    isProcessAlive,
    signalRecordedProcessTreeWithResult,
    waitForSpawnedProcessTreeExit,
} from '@core/process-control';
import { gatewayEvents } from '@gateway/events';
import { buildTaskWebhookPayload, dispatchTaskWebhook } from '@gateway/webhook';
import { interruptOpenCodeServerSession } from '@worker/runners/opencode-server';
import {
    HTTP_RUNNER_LAUNCH_PROTOCOL,
    LEGACY_GUARDIAN_LAUNCH_PROTOCOL,
    TOKEN_GUARDIAN_LAUNCH_PROTOCOL,
} from '@core/launch-protocol';

export async function checkHeartbeats(
    heartbeatTimeoutMs: number,
    isOwnedRun: (taskId: number, runId: number) => boolean = () => false,
    shouldStop: () => boolean = () => false,
) {
    const staleRuns = await TaskRunService.getStaleRuns(heartbeatTimeoutMs);
    const result = {
        staleRuns: staleRuns.length,
        recoveredRuns: 0,
        quarantinedRuns: 0,
        failedRuns: 0,
    };
    if (staleRuns.length === 0) return result;

    for (const run of staleRuns) {
        // 让锁心跳、停机信号和 Worker 定时器能在大量隔离记录之间运行；
        // 单次 OS 进程探测有界后，停机最多再等待当前这一条。
        await Bun.sleep(1);
        if (shouldStop()) break;
        if (isOwnedRun(run.taskId, run.runId)) continue;
        try {
            if (run.launchProtocol != null
                && run.launchProtocol !== LEGACY_GUARDIAN_LAUNCH_PROTOCOL
                && run.launchProtocol !== TOKEN_GUARDIAN_LAUNCH_PROTOCOL
                && run.launchProtocol !== HTTP_RUNNER_LAUNCH_PROTOCOL) {
                console.warn(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'unknown launch protocol remains quarantined',
                    taskId: run.taskId,
                    runId: run.runId,
                    launchProtocol: run.launchProtocol,
                    remediation: '升级到支持该协议的 SuperTask 版本；禁止使用 run abandon 绕过未知协议',
                }));
                result.quarantinedRuns += 1;
                continue;
            }
            if (run.launchProtocol === HTTP_RUNNER_LAUNCH_PROTOCOL) {
                if (run.ownerAlive) {
                    console.warn(JSON.stringify({
                        ts: new Date().toISOString(),
                        level: 'warn',
                        msg: 'stale http runner run still has live owner pid; run remains quarantined',
                        taskId: run.taskId,
                        runId: run.runId,
                        workerPid: run.workerPid,
                    }));
                    result.quarantinedRuns += 1;
                    continue;
                }
                // HTTP Runner 没有本地子进程，原 Worker 进程已退出时先中断远端会话再收敛数据库状态；
                // 若远端服务已配置但中断失败，则保持隔离并在下次心跳检查继续重试，防止并发双写。
                if (run.sessionId) {
                    const interruptOutcome = await interruptOpenCodeServerSession(run.sessionId);
                    if (interruptOutcome === 'failed') {
                        console.warn(JSON.stringify({
                            ts: new Date().toISOString(),
                            level: 'warn',
                            msg: 'stale http runner remote interrupt failed; run remains quarantined',
                            taskId: run.taskId,
                            runId: run.runId,
                            sessionId: run.sessionId,
                        }));
                        result.quarantinedRuns += 1;
                        continue;
                    }
                }
            }
            if (run.childPid != null
                && run.launchProtocol !== TOKEN_GUARDIAN_LAUNCH_PROTOCOL) {
                if (run.childPid > 0
                    && !isProcessAlive(run.childPid)
                    && inspectSpawnedProcessTreePresence(run.childPid) === 'not-running') {
                    // 旧协议没有不可复用的进程身份，绝不向存活或状态不明的 PID/PGID 发信号；
                    // 仅在进程与进程组均明确不存在时才安全收敛数据库状态。
                } else {
                    console.warn(JSON.stringify({
                        ts: new Date().toISOString(),
                        level: 'warn',
                        msg: 'stale run has no per-run process identity; run remains quarantined',
                        taskId: run.taskId,
                        runId: run.runId,
                        childPid: run.childPid,
                        launchProtocol: run.launchProtocol,
                        remediation: '旧启动协议不能排除 PID 复用，禁止自动终止；请人工确认进程与数据状态',
                    }));
                    result.quarantinedRuns += 1;
                    continue;
                }
            }
            if (run.childPid == null && run.launchProtocol == null) {
                console.warn(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'legacy stale run has no recorded child pid; run remains quarantined',
                    taskId: run.taskId,
                    runId: run.runId,
                    remediation: {
                        taskCwd: run.taskCwd,
                        owner: run.ownerAlive
                            ? `owner PID ${run.workerPid} 仍存活，必须先确认并停止对应进程`
                            : 'owner PID 已退出或未记录',
                        cancelCommand: run.taskStatus === 'cancelled'
                            ? null
                            : run.taskCwd == null
                                ? `任务没有记录 cwd，请在 Dashboard 取消任务 #${run.taskId}`
                                : `在 ${run.taskCwd} 执行: supertask cancel --id ${run.taskId}`,
                        abandonCommand: `确认没有遗留 OpenCode 进程后执行: supertask run abandon --id ${run.runId} --confirm ABANDON`,
                    },
                }));
                result.quarantinedRuns += 1;
                continue;
            }
            if (run.childPid != null
                && run.childPid > 0
                && run.launchProtocol === TOKEN_GUARDIAN_LAUNCH_PROTOCOL) {
                const expectedExecutable = openCodeExecutable();
                const signalResult = signalRecordedProcessTreeWithResult(
                    run.childPid,
                    'SIGKILL',
                    expectedExecutable,
                    run.launchProtocol,
                    run.lockedBy,
                );
                if (signalResult === 'signalled') {
                    const exited = await waitForSpawnedProcessTreeExit(run.childPid);
                    if (!exited) {
                        console.warn(JSON.stringify({
                            ts: new Date().toISOString(),
                            level: 'warn',
                            msg: 'stale child process did not exit; task remains quarantined',
                            taskId: run.taskId,
                            runId: run.runId,
                            childPid: run.childPid,
                        }));
                        result.quarantinedRuns += 1;
                        continue;
                    }
                } else if (signalResult !== 'not-running') {
                    console.warn(JSON.stringify({
                        ts: new Date().toISOString(),
                        level: 'warn',
                        msg: 'stale child process could not be safely terminated; task remains quarantined',
                        taskId: run.taskId,
                        runId: run.runId,
                        childPid: run.childPid,
                        reason: signalResult,
                    }));
                    result.quarantinedRuns += 1;
                    continue;
                }
            }

            const recoveryReason = `执行所有者退出或心跳超时 (${heartbeatTimeoutMs / 1000}s)，Watchdog 已确认子进程结束`;
            let cascadedDeadLetters: Awaited<ReturnType<typeof TaskService.getById>>[] = [];
            let closedCancelledTask: Awaited<ReturnType<typeof TaskService.getById>> = null;
            const recovery = await TaskService.recoverRun(
                run.taskId,
                run.runId,
                recoveryReason,
                {
                    onCascadedDeadLetter: (cascaded) => {
                        cascadedDeadLetters = cascaded;
                    },
                    onClosedCancelledTask: (cancelledTask) => {
                        closedCancelledTask = cancelledTask;
                    },
                },
            );
            if (!recovery) {
                if (closedCancelledTask) {
                    const cancelled = closedCancelledTask as NonNullable<typeof closedCancelledTask>;
                    gatewayEvents.emitRunFinished({
                        runId: run.runId,
                        taskId: run.taskId,
                        status: 'failed',
                        taskStatus: 'cancelled',
                        cwd: run.taskCwd,
                    });
                    gatewayEvents.emitTaskChanged({
                        taskId: run.taskId,
                        cwd: run.taskCwd,
                        status: 'cancelled',
                        reason: 'watchdog-close-cancelled',
                    });
                    void dispatchTaskWebhook(buildTaskWebhookPayload(
                        'task.cancelled',
                        cancelled,
                        { id: run.runId, sessionId: run.sessionId, status: 'failed' },
                        recoveryReason,
                    ));
                }
                continue;
            }
            result.recoveredRuns += 1;
            gatewayEvents.emitRunFinished({
                runId: run.runId,
                taskId: run.taskId,
                status: 'failed',
                taskStatus: recovery.status,
                cwd: run.taskCwd,
            });
            gatewayEvents.emitTaskChanged({
                taskId: run.taskId,
                cwd: run.taskCwd,
                status: recovery.status,
                reason: 'watchdog-recover',
            });
            if (recovery.task) {
                const eventName = recovery.status === 'dead_letter' ? 'task.dead_letter' : 'task.failed';
                void dispatchTaskWebhook(buildTaskWebhookPayload(
                    eventName,
                    recovery.task,
                    { id: run.runId, sessionId: run.sessionId, status: 'failed' },
                    recoveryReason,
                ));
            }
            for (const dependent of cascadedDeadLetters) {
                if (!dependent) continue;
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
            if (recovery.status === 'pending' && (recovery.retryAfterMs == null || recovery.retryAfterMs <= Date.now())) {
                gatewayEvents.requestWake('watchdog-recover');
            }

            if (recovery.status === 'dead_letter') {
                console.log(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'task dead_letter',
                    taskId: run.taskId,
                    runId: run.runId,
                    retryCount: recovery.retryCount,
                    maxRetries: run.taskMaxRetries,
                }));
            } else {
                console.log(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'task retry scheduled',
                    taskId: run.taskId,
                    runId: run.runId,
                    retryCount: recovery.retryCount,
                    retryAfterMs: recovery.retryAfterMs == null
                        ? null
                        : Math.max(0, recovery.retryAfterMs - Date.now()),
                }));
            }
        } catch (err) {
            result.failedRuns += 1;
            console.error(JSON.stringify({
                ts: new Date().toISOString(),
                level: 'error',
                msg: 'failed to process stale run',
                runId: run.runId,
                taskId: run.taskId,
                error: err instanceof Error ? err.message : String(err),
            }));
        }
    }
    return result;
}
