import { realpathSync } from 'fs';
import { resolve } from 'path';
import { DB_FILE_PATH, getSqlite } from '@core/db';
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
const GATEWAY_LOCK_STALE_MS = 30_000;
const GATEWAY_VERIFY_TIMEOUT_MS = 1_000;

interface LocalGatewayLock {
    pid: number;
    readyAt: number;
}

function canonicalizeDbPath(filePath: string): string {
    if (filePath === ':memory:') return filePath;
    try {
        return realpathSync(filePath);
    } catch {
        return resolve(filePath);
    }
}

function readFreshReadyGatewayLock(): LocalGatewayLock | null {
    try {
        const row = getSqlite().query(
            'SELECT pid, heartbeat_at, ready_at FROM gateway_lock WHERE id = 1',
        ).get() as { pid: number; heartbeat_at: number; ready_at: number | null } | null;
        if (!row || row.ready_at == null) return null;
        if (Date.now() - row.heartbeat_at >= GATEWAY_LOCK_STALE_MS) return null;
        return { pid: row.pid, readyAt: row.ready_at };
    } catch {
        return null;
    }
}

export async function verifyGatewayMatchesLocalDb(
    baseUrl: string,
    signal: AbortSignal,
    fetchImpl: (input: string | URL, init?: RequestInit) => Promise<Response> = fetch,
): Promise<boolean> {
    const localLock = readFreshReadyGatewayLock();
    if (!localLock || signal.aborted) return false;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), GATEWAY_VERIFY_TIMEOUT_MS);

    try {
        const response = await fetchImpl(`${baseUrl}/health`, {
            headers: { accept: 'application/json' },
            redirect: 'error',
            signal: controller.signal,
        });
        if (response.status !== 200 && response.status !== 503) return false;
        const data = await response.json() as {
            pid?: unknown;
            dbPath?: unknown;
            lock?: { pid?: unknown; readyAt?: unknown } | null;
        };
        if (typeof data.pid !== 'number' || data.pid !== localLock.pid) return false;
        if (typeof data.dbPath !== 'string' || !data.dbPath.trim()
            || canonicalizeDbPath(data.dbPath) !== canonicalizeDbPath(DB_FILE_PATH)) {
            return false;
        }
        if (!data.lock || typeof data.lock !== 'object') return false;
        return data.lock.pid === localLock.pid && data.lock.readyAt === localLock.readyAt;
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
    }
}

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

export async function tryFollowViaSse(
    runId: number,
    onChunk: (line: string) => void,
    signal: AbortSignal,
    options: {
        baseUrl?: string | null;
        fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
        tailLines?: number;
    } = {},
): Promise<boolean> {
    const baseUrl = options.baseUrl === undefined
        ? resolveDashboardBaseUrl(process.env, DB_FILE_PATH)
        : options.baseUrl;
    if (!baseUrl) return false;

    const localLock = readFreshReadyGatewayLock();
    if (!localLock || signal.aborted) return false;

    const fetchImpl = options.fetchImpl ?? fetch;
    const matched = await verifyGatewayMatchesLocalDb(baseUrl, signal, fetchImpl);
    if (!matched) return false;

    const streamParams = new URLSearchParams({
        expectedPid: String(localLock.pid),
        expectedReadyAt: String(localLock.readyAt),
        expectedDb: canonicalizeDbPath(DB_FILE_PATH),
    });
    if (options.tailLines !== undefined && options.tailLines > 0) {
        streamParams.set('tail', String(options.tailLines));
    }

    try {
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        const apiToken = process.env.SUPERTASK_API_TOKEN?.trim();
        if (apiToken) {
            headers.authorization = `Bearer ${apiToken}`;
        }
        const response = await fetchImpl(`${baseUrl}/api/runs/${runId}/stream?${streamParams.toString()}`, {
            headers,
            redirect: 'error',
            signal,
        });
        if (!response.ok || !response.body) return false;

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];
        let sawDone = false;

        const emit = (chunk: string) => {
            onChunk(chunk);
        };

        const flushEvent = () => {
            if (dataLines.length === 0) return;
            const raw = dataLines.join('\n');
            dataLines = [];
            if (currentEvent === 'done') {
                sawDone = true;
            } else if (currentEvent === 'snapshot') {
                try {
                    const parsed = JSON.parse(raw) as { raw?: unknown; log?: unknown };
                    const content = typeof parsed.raw === 'string'
                        ? parsed.raw
                        : typeof parsed.log === 'string'
                            ? parsed.log
                            : '';
                    if (content) emit(content.endsWith('\n') ? content : `${content}\n`);
                } catch {
                }
            } else if (currentEvent === 'log' || currentEvent === 'line' || currentEvent === 'message') {
                try {
                    const parsed = JSON.parse(raw) as { line?: unknown; text?: unknown; log?: unknown };
                    if (typeof parsed.line === 'string') emit(`${parsed.line}\n`);
                    else if (typeof parsed.text === 'string') emit(`${parsed.text}\n`);
                    else if (typeof parsed.log === 'string' && parsed.log) emit(parsed.log.endsWith('\n') ? parsed.log : `${parsed.log}\n`);
                } catch {
                    emit(`${raw}\n`);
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
        return sawDone;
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
        let sseEmitted = '';
        if (initial.runId !== null && initial.status === 'running') {
            const streamedDone = await tryFollowViaSse(
                initial.runId,
                (chunk) => {
                    sseEmitted += chunk;
                    process.stdout.write(chunk);
                },
                controller.signal,
                { tailLines: options.tailLines },
            );
            if (streamedDone || controller.signal.aborted) return;
        }

        let printedLength = sseEmitted.length > 0 ? 0 : initial.totalLength;
        if (sseEmitted.length === 0 && initial.log) {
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
        let pendingPrefix = sseEmitted;

        while (!controller.signal.aborted) {
            await Bun.sleep(pollIntervalMs);
            if (controller.signal.aborted) break;

            if (activeRunId === null) {
                const latestMeta = (await TaskRunService.getLatestMetaByTaskIds([initial.taskId], { includePreview: false })).get(initial.taskId);
                if (latestMeta) {
                    activeRunId = latestMeta.id;
                    printedLength = 0;
                    pendingPrefix = '';
                }
            }

            if (activeRunId !== null) {
                const slice = await TaskRunService.getLogById(activeRunId, { offset: printedLength });
                if (!slice) break;
                if (slice.log.length > 0) {
                    let output = slice.log;
                    if (pendingPrefix) {
                        const normalized = output.endsWith('\n') ? output : `${output}\n`;
                        if (normalized.startsWith(pendingPrefix)) {
                            output = normalized.slice(pendingPrefix.length);
                        }
                        pendingPrefix = '';
                    }
                    if (output.length > 0) {
                        process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
                    }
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
