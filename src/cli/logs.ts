import { DB_FILE_PATH } from '@core/db';
import { TaskService } from '@core/services/task.service';
import { TaskRunService } from '@core/services/task-run.service';
import { resolveDashboardBaseUrl } from './gateway-wake';
import { renderTaskLogs, type TaskLogsPayload } from './output';
import type { CliLocale } from './i18n';

export interface CliLogsOptions {
    taskId?: number;
    runId?: number;
    tailLines: number;
    follow?: boolean;
    json?: boolean;
    cwd: string;
    locale: CliLocale;
    pollIntervalMs?: number;
}

const TERMINAL_TASK_STATUSES = new Set(['done', 'dead_letter', 'cancelled']);
const TERMINAL_RUN_STATUSES = new Set(['done', 'failed']);

function sliceTailLines(
    content: string,
    tailLines: number,
): { log: string; totalLength: number; truncated: boolean } {
    const totalLength = content.length;
    if (!content) return { log: '', totalLength: 0, truncated: false };
    const lines = content.split('\n');
    const truncated = lines.length > tailLines;
    const log = truncated ? lines.slice(-tailLines).join('\n') : content;
    return { log, totalLength, truncated };
}

export async function resolveTaskLogs(options: {
    taskId?: number;
    runId?: number;
    tailLines: number;
    cwd: string;
}): Promise<TaskLogsPayload> {
    if (options.taskId === undefined && options.runId === undefined) {
        throw new Error('请指定 --id 或 --run-id');
    }

    if (options.runId !== undefined) {
        const slice = await TaskRunService.getLogById(options.runId, { tailLines: options.tailLines });
        if (!slice) throw new Error(`run #${options.runId} 不存在`);
        if (options.taskId !== undefined && slice.taskId !== options.taskId) {
            throw new Error(`run #${options.runId} 不属于任务 #${options.taskId}`);
        }
        const task = await TaskService.getById(slice.taskId, { cwd: options.cwd });
        if (!task) throw new Error(`run #${options.runId} 不存在于当前项目`);
        return {
            taskId: slice.taskId,
            runId: slice.id,
            status: slice.status,
            sessionId: slice.sessionId,
            totalLength: slice.totalLength,
            truncated: slice.truncated,
            log: slice.log,
        };
    }

    const task = await TaskService.getById(options.taskId!, { cwd: options.cwd });
    if (!task) throw new Error(`任务 #${options.taskId} 不存在于当前项目`);

    const latestMeta = (await TaskRunService.getLatestMetaByTaskIds([task.id], { includePreview: false })).get(task.id);
    if (latestMeta) {
        const slice = await TaskRunService.getLogById(latestMeta.id, { tailLines: options.tailLines });
        if (slice) {
            return {
                taskId: task.id,
                runId: slice.id,
                status: slice.status,
                sessionId: slice.sessionId,
                totalLength: slice.totalLength,
                truncated: slice.truncated,
                log: slice.log,
            };
        }
    }

    const fallback = sliceTailLines(task.resultLog ?? '', options.tailLines);
    return {
        taskId: task.id,
        runId: null,
        status: task.status,
        sessionId: null,
        totalLength: fallback.totalLength,
        truncated: fallback.truncated,
        log: fallback.log,
    };
}

async function tryFollowViaSse(
    runId: number,
    onChunk: (line: string) => void,
    signal: AbortSignal,
): Promise<boolean> {
    const baseUrl = resolveDashboardBaseUrl(process.env, DB_FILE_PATH);
    if (!baseUrl) return false;

    try {
        const response = await fetch(`${baseUrl}/api/runs/${runId}/stream`, {
            headers: { accept: 'text/event-stream' },
            signal,
        });
        if (!response.ok || !response.body) return false;

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];

        const flushEvent = () => {
            if (dataLines.length === 0) return;
            const raw = dataLines.join('\n');
            dataLines = [];
            if (currentEvent === 'log' || currentEvent === 'line' || currentEvent === 'message') {
                try {
                    const parsed = JSON.parse(raw) as { line?: unknown; text?: unknown; log?: unknown };
                    if (typeof parsed.line === 'string') onChunk(`${parsed.line}\n`);
                    else if (typeof parsed.text === 'string') onChunk(`${parsed.text}\n`);
                    else if (typeof parsed.log === 'string' && parsed.log) onChunk(parsed.log.endsWith('\n') ? parsed.log : `${parsed.log}\n`);
                } catch {
                    onChunk(`${raw}\n`);
                }
            }
            currentEvent = 'message';
        };

        while (!signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
                if (line === '') {
                    flushEvent();
                } else if (line.startsWith('event:')) {
                    currentEvent = line.slice(6).trim();
                } else if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).trimStart());
                }
            }
        }
        flushEvent();
        return true;
    } catch {
        return false;
    }
}

export async function runLogsCommand(options: CliLogsOptions): Promise<void> {
    const initial = await resolveTaskLogs({
        taskId: options.taskId,
        runId: options.runId,
        tailLines: options.tailLines,
        cwd: options.cwd,
    });

    if (!options.follow) {
        console.log(renderTaskLogs(initial, { json: options.json, locale: options.locale }));
        return;
    }

    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.once('SIGINT', onSigint);

    try {
        if (initial.runId !== null && initial.status === 'running') {
            const streamed = await tryFollowViaSse(
                initial.runId,
                (chunk) => process.stdout.write(chunk),
                controller.signal,
            );
            if (streamed || controller.signal.aborted) return;
        }

        let printedLength = initial.totalLength;
        if (initial.log) {
            process.stdout.write(initial.log.endsWith('\n') ? initial.log : `${initial.log}\n`);
        }

        const isDone = (payload: TaskLogsPayload): boolean => {
            if (payload.runId !== null) {
                return payload.status !== null && TERMINAL_RUN_STATUSES.has(payload.status);
            }
            return payload.status !== null && TERMINAL_TASK_STATUSES.has(payload.status);
        };

        if (isDone(initial)) return;

        const pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 400);
        let activeRunId = initial.runId;

        while (!controller.signal.aborted) {
            await Bun.sleep(pollIntervalMs);
            if (controller.signal.aborted) break;

            if (activeRunId === null) {
                const latestMeta = (await TaskRunService.getLatestMetaByTaskIds([initial.taskId], { includePreview: false })).get(initial.taskId);
                if (latestMeta) {
                    activeRunId = latestMeta.id;
                    printedLength = 0;
                }
            }

            if (activeRunId !== null) {
                const slice = await TaskRunService.getLogById(activeRunId, { offset: printedLength });
                if (!slice) break;
                if (slice.log.length > 0) {
                    process.stdout.write(slice.log.endsWith('\n') ? slice.log : `${slice.log}\n`);
                    printedLength = slice.totalLength;
                }
                if (slice.status !== null && TERMINAL_RUN_STATUSES.has(slice.status)) break;
            } else {
                const task = await TaskService.getById(initial.taskId, { cwd: options.cwd });
                if (!task) break;
                const full = task.resultLog ?? '';
                if (full.length > printedLength) {
                    const delta = full.slice(printedLength);
                    process.stdout.write(delta.endsWith('\n') ? delta : `${delta}\n`);
                    printedLength = full.length;
                }
                if (task.status !== null && TERMINAL_TASK_STATUSES.has(task.status)) break;
            }
        }
    } finally {
        process.off('SIGINT', onSigint);
    }
}
