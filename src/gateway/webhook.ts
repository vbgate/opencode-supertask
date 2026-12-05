import { createHmac } from 'crypto';
import type { Task } from '@core/db/schema';
import { parseTaskMetadata, type TaskMetadata } from '@core/metadata';

export type TaskWebhookEventName =
    | 'task.done'
    | 'task.failed'
    | 'task.dead_letter'
    | 'task.cancelled';

export interface TaskWebhookPayload {
    event: TaskWebhookEventName;
    timestamp: number;
    task: {
        id: number;
        name: string;
        agent: string;
        model: string | null;
        variant: string | null;
        cwd: string | null;
        templateId: number | null;
        status: string;
        metadata: TaskMetadata | null;
        startedAt: number | null;
        finishedAt: number | null;
        durationMs: number;
    };
    run: {
        id: number | null;
        sessionId: string | null;
        status: string;
    };
    outputSummary: string;
}

export interface WebhookDispatchOptions {
    url?: string;
    secret?: string;
    timeoutMs?: number;
    maxAttempts?: number;
    fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_ATTEMPTS = 2;
const MAX_SUMMARY_CHARS = 2_000;
const pendingWebhooks = new Set<Promise<boolean>>();

export async function drainPendingWebhooks(timeoutMs = 3_000): Promise<void> {
    if (pendingWebhooks.size === 0) return;
    const all = Promise.allSettled([...pendingWebhooks]).then(() => undefined);
    if (timeoutMs <= 0) {
        await all;
        return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        await Promise.race([
            all,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export function signWebhookPayload(secret: string, timestamp: number, body: string): string {
    const digest = createHmac('sha256', secret)
        .update(`${timestamp}.${body}`)
        .digest('hex');
    return `sha256=${digest}`;
}

export function extractOutputSummary(rawLog: string | null | undefined, maxChars = MAX_SUMMARY_CHARS): string {
    if (!rawLog) return '';
    const texts: string[] = [];
    let framed = false;
    for (const line of rawLog.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
            const event = JSON.parse(trimmed) as {
                type?: string;
                part?: {
                    text?: string;
                    state?: { status?: string; error?: string };
                };
                error?: { message?: string; data?: { message?: string } };
            };
            if (event.type) framed = true;
            if (event.type === 'text' && typeof event.part?.text === 'string' && event.part.text.trim()) {
                texts.push(event.part.text.trim());
            } else if (event.type === 'error') {
                const msg = event.error?.data?.message || event.error?.message;
                if (typeof msg === 'string' && msg.trim()) texts.push(msg.trim());
            } else if (
                event.type === 'tool_use'
                && event.part?.state?.status === 'error'
                && typeof event.part.state.error === 'string'
                && event.part.state.error.trim()
            ) {
                texts.push(event.part.state.error.trim());
            }
        } catch {
            if (!framed) texts.push(trimmed);
        }
    }
    const combined = texts.join('\n').trim();
    if (combined.length <= maxChars) return combined;
    return `${combined.slice(0, Math.max(0, maxChars - 1))}…`;
}

function toMs(value: Date | number | null | undefined): number | null {
    if (value == null) return null;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    return null;
}

export function buildTaskWebhookPayload(
    event: TaskWebhookEventName,
    task: Pick<Task, 'id' | 'name' | 'agent' | 'model' | 'variant' | 'cwd' | 'templateId' | 'status' | 'metadata' | 'startedAt' | 'finishedAt' | 'resultLog'>,
    run: { id: number | null; sessionId: string | null; status: string },
    outputOverride?: string,
): TaskWebhookPayload {
    const startedAt = toMs(task.startedAt);
    const finishedAt = toMs(task.finishedAt) ?? Date.now();
    const durationMs = startedAt != null && finishedAt > startedAt ? finishedAt - startedAt : 0;
    return {
        event,
        timestamp: Date.now(),
        task: {
            id: task.id,
            name: task.name,
            agent: task.agent,
            model: task.model ?? null,
            variant: task.variant ?? null,
            cwd: task.cwd ?? null,
            templateId: task.templateId ?? null,
            status: task.status ?? event.slice('task.'.length),
            metadata: parseTaskMetadata(task.metadata),
            startedAt,
            finishedAt,
            durationMs,
        },
        run,
        outputSummary: extractOutputSummary(outputOverride ?? task.resultLog),
    };
}

/**
 * 异步投递任务生命周期 Webhook（best-effort，绝不抛错、绝不阻塞 Worker 主循环）。
 * 仅在配置了 SUPERTASK_WEBHOOK_URL 时生效；配置 SUPERTASK_WEBHOOK_SECRET 时自动附加 HMAC-SHA256 签名。
 */
export function dispatchTaskWebhook(
    payload: TaskWebhookPayload,
    options: WebhookDispatchOptions = {},
): Promise<boolean> {
    const task = deliverTaskWebhook(payload, options);
    pendingWebhooks.add(task);
    void task.finally(() => {
        pendingWebhooks.delete(task);
    });
    return task;
}

async function deliverTaskWebhook(
    payload: TaskWebhookPayload,
    options: WebhookDispatchOptions = {},
): Promise<boolean> {
    const url = (options.url ?? process.env.SUPERTASK_WEBHOOK_URL ?? '').trim();
    if (!url) return false;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    } catch {
        return false;
    }

    const secret = (options.secret ?? process.env.SUPERTASK_WEBHOOK_SECRET ?? '').trim();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    const fetchFn = options.fetchImpl ?? fetch;
    const body = JSON.stringify(payload);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const ts = Date.now();
        const headers: Record<string, string> = {
            'content-type': 'application/json',
            'x-supertask-event': payload.event,
            'x-supertask-timestamp': String(ts),
        };
        if (secret) {
            headers['x-supertask-signature'] = signWebhookPayload(secret, ts, body);
        }
        try {
            const resp = await fetchFn(url, {
                method: 'POST',
                headers,
                body,
                redirect: 'error',
                signal: AbortSignal.timeout(timeoutMs),
            });
            if (resp.ok) return true;
            if (resp.status >= 400 && resp.status < 500 && resp.status !== 429) {
                console.warn(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'task webhook rejected',
                    event: payload.event,
                    taskId: payload.task.id,
                    status: resp.status,
                }));
                return false;
            }
            if (attempt >= maxAttempts) {
                console.warn(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'task webhook delivery exhausted',
                    event: payload.event,
                    taskId: payload.task.id,
                    status: resp.status,
                    attempts: maxAttempts,
                }));
                return false;
            }
        } catch (err) {
            if (attempt >= maxAttempts) {
                console.warn(JSON.stringify({
                    ts: new Date().toISOString(),
                    level: 'warn',
                    msg: 'task webhook delivery failed',
                    event: payload.event,
                    taskId: payload.task.id,
                    error: err instanceof Error ? err.message : String(err),
                }));
                return false;
            }
        }
        if (attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
        }
    }
    return false;
}
