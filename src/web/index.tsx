import { Hono, type Context } from 'hono';
import { timingSafeEqual } from 'crypto';
import { and, asc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
    existsSync,
    mkdirSync,
    readdirSync,
    realpathSync,
    renameSync,
    statSync,
    writeFileSync,
} from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { DB_FILE_PATH, db, schema, sqlite } from '@core/db';
import type { TaskRunStatus, TaskStatus } from '@core/db/schema';
import { parseTaskMetadata } from '@core/metadata';
import { loadOpenCodeCatalog } from '@core/opencode-catalog';
import { openCodeExecutable } from '@core/opencode-cli';
import { TASK_BATCH_TRIM_CHARACTERS } from '@core/task-batch';
import { validateTaskWorkingDirectory } from '@core/task-working-directory';
import {
    DatabaseMaintenanceConflictError,
    DatabaseMaintenanceService,
} from '@core/services/database-maintenance.service';
import { TaskRunService } from '@core/services/task-run.service';
import {
    batchIdMatchCondition,
    TaskDeletionConflictError,
    TaskService,
    type TaskListOptions,
} from '@core/services/task.service';
import { normalizeTaskBatchId } from '@core/task-batch';
import { TaskTemplateService } from '@core/services/task-template.service';
import { getConfigPath, loadConfig, validateConfig, type GatewayConfig } from '@gateway/config';
import { gatewayEvents, type GatewayEvent, type RunFinishedEvent, type RunLogEvent } from '@gateway/events';
import { getGatewayHealth } from '@gateway/health';
import { triggerTaskFromTemplate } from '@gateway/scheduler/job-templates';
import { buildTaskWebhookPayload, dispatchTaskWebhook } from '@gateway/webhook';
import type { Task } from '@core/db/schema';
import type { GatewayDiagnostic } from '../daemon/pm2';
import { serveAppCss, serveAppJs, serveI18nJs } from './assets';
import { getDashboardGatewayDiagnostic } from './gateway-diagnostic';
import { negotiateLocale, parseLocale, SUPPORTED_LOCALES, t, type Locale } from './i18n';
import { LEGACY_PROJECT_FILTER, renderLayout, type SidebarContext } from './layout';
import {
    findRunCommandMetadata,
    isValidSessionId,
    maskSessionId,
    presentRunLog,
    sessionCommand,
} from './log-presenter';
import {
    editableTaskPayload,
    parseCloneOverrides,
    parseIdArray,
    parseTaskPayload,
    parseTemplatePayload,
} from './payload';
import { renderRunsView, type RunListRow } from './views/runs';
import { renderSystemView } from './views/system';
import { renderTasksView } from './views/tasks';
import { renderTemplatesView } from './views/templates';

export {
    findRunCommandMetadata,
    presentRunLog,
    sessionCommand,
} from './log-presenter';

const app = new Hono();
const TASK_STATUSES = new Set<TaskStatus>([
    'pending', 'running', 'done', 'failed', 'dead_letter', 'cancelled',
]);
const RUN_STATUSES = new Set<TaskRunStatus>(['running', 'done', 'failed']);
const LOOPBACK_HOST_PATTERN = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const SSE_KEEPALIVE_MS = 15_000;

let runtimeConfig: GatewayConfig | null = null;
let restartScheduled = false;

export function setDashboardRuntimeConfig(config: GatewayConfig | null): void {
    runtimeConfig = config === null ? null : structuredClone(config);
}

function configsEqual(left: GatewayConfig, right: GatewayConfig): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function resolveDashboardConfigState(
    runtimeAvailable: boolean,
    restartRequired: boolean,
    managedRestart: boolean,
): 'foreground' | 'applied' | 'pending' | 'manual' {
    if (!runtimeAvailable) return 'foreground';
    if (!restartRequired) return 'applied';
    return managedRestart ? 'pending' : 'manual';
}

export function isSafeDashboardRestartTarget(
    diagnostic: GatewayDiagnostic,
    currentPid: number,
): boolean {
    return diagnostic.pm2Installed
        && diagnostic.processFound
        && diagnostic.status === 'online'
        && diagnostic.pid === currentPid
        && diagnostic.ready
        && diagnostic.scopeMatches;
}

async function canRestartCurrentGateway(fresh = false): Promise<boolean> {
    if (runtimeConfig === null) return false;
    try {
        return isSafeDashboardRestartTarget(
            await getDashboardGatewayDiagnostic({ fresh }),
            process.pid,
        );
    } catch {
        return false;
    }
}

interface CachedConfigEntry {
    path: string;
    mtimeMs: number | null;
    checkedAt: number;
    config: GatewayConfig;
}

const CONFIG_CACHE_TTL_MS = 2_000;
let cachedDisplayConfig: CachedConfigEntry | null = null;

function safeReadConfigForDisplay(options: { fresh?: boolean } = {}): GatewayConfig {
    const configPath = getConfigPath();
    const now = Date.now();
    if (!options.fresh
        && cachedDisplayConfig
        && cachedDisplayConfig.path === configPath
        && now - cachedDisplayConfig.checkedAt < CONFIG_CACHE_TTL_MS) {
        return cachedDisplayConfig.config;
    }
    try {
        let mtimeMs: number | null = null;
        try {
            mtimeMs = statSync(configPath).mtimeMs;
        } catch {
            mtimeMs = null;
        }
        if (!options.fresh
            && cachedDisplayConfig
            && cachedDisplayConfig.path === configPath
            && cachedDisplayConfig.mtimeMs === mtimeMs) {
            cachedDisplayConfig.checkedAt = now;
            return cachedDisplayConfig.config;
        }
        const config = loadConfig();
        cachedDisplayConfig = { path: configPath, mtimeMs, checkedAt: now, config };
        return config;
    } catch {
        return runtimeConfig ?? validateConfig({ configVersion: 2 });
    }
}

function writeConfig(cfg: GatewayConfig): void {
    const configPath = getConfigPath();
    const dir = dirname(configPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tempPath = `${configPath}.${process.pid}.tmp`;
    writeFileSync(tempPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    renameSync(tempPath, configPath);
    cachedDisplayConfig = null;
}

function parsePositiveInteger(value: string): number | null {
    if (!/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegativeInteger(value: string): number | null {
    if (!/^\d+$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseTaskStatus(value: string): TaskStatus | null {
    return TASK_STATUSES.has(value as TaskStatus) ? value as TaskStatus : null;
}

function parseRunStatus(value: string): TaskRunStatus | null {
    return RUN_STATUSES.has(value as TaskRunStatus) ? value as TaskRunStatus : null;
}

function resolveLocale(c: Context): Locale {
    const requested = parseLocale(c.req.query('lang'));
    if (requested) return requested;

    const cookie = c.req.header('Cookie') ?? '';
    const match = /(?:^|;\s*)supertask_locale=([^;]+)/.exec(cookie);
    if (match) {
        try {
            const saved = parseLocale(decodeURIComponent(match[1]));
            if (saved) return saved;
        } catch {
            // Ignore malformed client cookies.
        }
    }

    return negotiateLocale(c.req.header('Accept-Language'));
}

function listChildDirectories(path: string): Array<{ name: string; path: string; hidden: boolean }> {
    return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
        const entryPath = join(path, entry.name);
        if (entry.isDirectory()) return [{ name: entry.name, path: entryPath, hidden: entry.name.startsWith('.') }];
        if (!entry.isSymbolicLink()) return [];
        try {
            return statSync(entryPath).isDirectory()
                ? [{ name: entry.name, path: entryPath, hidden: entry.name.startsWith('.') }]
                : [];
        } catch {
            return [];
        }
    }).sort((left, right) => {
        const leftHidden = left.name.startsWith('.');
        const rightHidden = right.name.startsWith('.');
        if (leftHidden !== rightHidden) return leftHidden ? 1 : -1;
        return left.name.localeCompare(right.name);
    });
}

function escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/g, '\\$&');
}

async function countFilteredTasks(options: TaskListOptions): Promise<number> {
    const { tasks, taskRuns } = schema;
    const conditions: SQL[] = [];

    if (options.activeExecution) {
        conditions.push(sql`(
            ${tasks.status} = 'running'
            OR EXISTS (
                SELECT 1 FROM ${taskRuns}
                WHERE ${taskRuns.taskId} = ${tasks.id}
                  AND ${taskRuns.status} = 'running'
            )
        )`);
    } else if (options.status) {
        conditions.push(eq(tasks.status, options.status));
    }
    if (options.batchId) {
        const trimmed = options.batchId.trim();
        conditions.push(sql`(
            ${tasks.batchId} = ${trimmed}
            OR trim(${tasks.batchId}, ${TASK_BATCH_TRIM_CHARACTERS}) = ${trimmed}
        )`);
    }
    if (options.agent) {
        conditions.push(eq(tasks.agent, options.agent));
    }
    if (options.templateId !== undefined) {
        conditions.push(eq(tasks.templateId, options.templateId));
    }
    if (options.search) {
        const trimmed = options.search.trim();
        if (trimmed) {
            const pattern = `%${escapeLikePattern(trimmed)}%`;
            const idCandidate = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
            const parsedId = /^\d+$/.test(idCandidate) ? Number(idCandidate) : null;
            const textMatch = sql`(
                ${tasks.name} LIKE ${pattern} ESCAPE '\\'
                OR ${tasks.prompt} LIKE ${pattern} ESCAPE '\\'
                OR ${tasks.batchId} LIKE ${pattern} ESCAPE '\\'
            )`;
            conditions.push(
                parsedId !== null && Number.isSafeInteger(parsedId) && parsedId > 0
                    ? or(eq(tasks.id, parsedId), textMatch)!
                    : textMatch,
            );
        }
    }
    if (options.legacyCwd) {
        conditions.push(or(isNull(tasks.cwd), sql`trim(${tasks.cwd}) = ''`)!);
    } else if (options.cwd) {
        conditions.push(eq(tasks.cwd, options.cwd));
    }

    const base = db.select({ count: sql<number>`count(*)` }).from(tasks).$dynamic();
    const row = conditions.length > 0 ? await base.where(and(...conditions)).get() : await base.get();
    return Number(row?.count ?? 0);
}

async function loadSidebarContext(
    projectFilter: string,
): Promise<SidebarContext> {
    const legacy = projectFilter === LEGACY_PROJECT_FILTER;
    const cwd = legacy ? '' : projectFilter;
    const [overview, templateStats] = await Promise.all([
        TaskService.dashboardOverview({
            ...(legacy ? { legacyCwd: true } : cwd ? { cwd } : {}),
            projectLimit: 1000,
        }),
        TaskTemplateService.stats(),
    ]);
    const activeCfg = runtimeConfig ?? safeReadConfigForDisplay();
    return {
        overview,
        activeProject: projectFilter,
        templateEnabledCount: templateStats.enabled,
        maxConcurrency: activeCfg.worker.maxConcurrency,
        health: getGatewayHealth(),
    };
}

function sseHeaders(): Record<string, string> {
    return {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
    };
}

function formatSseFrame(event: string, data: unknown): Uint8Array {
    return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// Global security middleware: loopback Host validation + security headers
app.use('*', async (c, next) => {
    const requestHostname = new URL(c.req.url).hostname;
    const hostHeader = c.req.header('Host');
    const loopbackHosts = ['localhost', '127.0.0.1', '[::1]'];
    const hostMatch = hostHeader?.match(LOOPBACK_HOST_PATTERN) ?? null;
    const hostPort = hostMatch?.[1] === undefined ? null : Number(hostMatch[1]);
    if (!loopbackHosts.includes(requestHostname)
        || (hostHeader !== undefined
            && (!hostMatch || (hostPort !== null && hostPort > 65_535)))) {
        return c.json({ error: 'invalid dashboard host' }, 421);
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'no-referrer');
});

// API CSRF / cross-site middleware
app.use('/api/*', async (c, next) => {
    const fetchSite = c.req.header('Sec-Fetch-Site');
    if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) {
        return c.json({ error: 'cross-site request rejected' }, 403);
    }
    if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();

    const origin = c.req.header('Origin');
    if (origin) {
        try {
            const originUrl = new URL(origin);
            const requestUrl = new URL(c.req.url);
            const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(originUrl.hostname);
            if (!loopback || originUrl.origin !== requestUrl.origin) {
                return c.json({ error: 'cross-site request rejected' }, 403);
            }
        } catch {
            return c.json({ error: 'invalid origin' }, 403);
        }
    }

    return next();
});

function isValidApiBearerToken(headerValue: string | undefined, expected: string): boolean {
    if (!headerValue) return false;
    const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
    if (!match) return false;
    const provided = Buffer.from(match[1], 'utf8');
    const target = Buffer.from(expected, 'utf8');
    if (provided.length !== target.length) return false;
    return timingSafeEqual(provided, target);
}

// Optional Bearer token authentication for all non-public routes (enabled when SUPERTASK_API_TOKEN is set).
// /health and /assets/* remain public for liveness checks and static bundles; all /api/* and SSR pages require valid Bearer auth.
app.use('*', async (c, next) => {
    const configured = process.env.SUPERTASK_API_TOKEN?.trim();
    if (!configured) return next();
    const pathname = c.req.path;
    if (pathname === '/health' || pathname.startsWith('/assets/')) return next();
    if (!isValidApiBearerToken(c.req.header('Authorization'), configured)) {
        c.header('WWW-Authenticate', 'Bearer');
        if (pathname.startsWith('/api/')) {
            return c.json({ error: 'Unauthorized' }, 401);
        }
        return c.text('Unauthorized', 401);
    }
    return next();
});

function notifyCascadedDeadLetters(cascaded: Task[]): void {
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

function emitScopedTaskBatchChanged(
    rows: Array<{ id?: number; cwd?: string | null }>,
    reason: string,
): void {
    const grouped = new Map<string | null, number[]>();
    for (const row of rows) {
        const key = row.cwd?.trim() || null;
        const list = grouped.get(key) ?? [];
        if (row.id !== undefined) list.push(row.id);
        grouped.set(key, list);
    }
    for (const [cwd, taskIds] of grouped) {
        gatewayEvents.emitTaskChanged({
            ...(taskIds.length > 0 ? { taskIds } : {}),
            cwd,
            reason,
        });
    }
}

// Static assets with content-hash ETag & immutable Cache-Control
app.get('/assets/app.css', (c) => serveAppCss(c));
app.get('/assets/app.js', (c) => serveAppJs(c));
for (const locale of SUPPORTED_LOCALES) {
    app.get(`/assets/i18n-${locale}.js`, (c) => serveI18nJs(c, locale));
}

// Health endpoint
app.get('/health', (c) => {
    const health = getGatewayHealth();
    return c.json(health, health.status === 'ok' ? 200 : 503);
});

// Internal zero-latency wake endpoint (loopback only, no DB writes)
app.post('/api/internal/wake', async (c) => {
    const raw: unknown = await c.req.json().catch(() => null);
    const reason = raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Record<string, unknown>).reason === 'string'
        ? (raw as Record<string, unknown>).reason as string
        : 'internal-wake';
    gatewayEvents.requestWake(reason);
    return c.body(null, 204);
});

// Global SSE event stream (supports optional ?cwd= scope isolation)
app.get('/api/events', (c) => {
    const scopeCwd = c.req.query('cwd')?.trim() || '';
    const encoder = new TextEncoder();
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            let closed = false;
            const safeEnqueue = (chunk: Uint8Array) => {
                if (closed) return;
                try {
                    controller.enqueue(chunk);
                } catch {
                    teardown();
                }
            };
            const unsubscribe = gatewayEvents.subscribe((event: GatewayEvent) => {
                if (scopeCwd) {
                    if (event.type === 'health:changed') {
                        // 全局健康状态对所有订阅方可见
                    } else if ('broadcast' in event && event.broadcast) {
                        // 显式全局广播事件（如清空数据库）
                    } else {
                        const eventCwd = 'cwd' in event ? event.cwd : undefined;
                        if (eventCwd !== scopeCwd) return;
                    }
                }
                safeEnqueue(formatSseFrame(event.type, event));
            }, { excludeRunLogs: true });

            const keepalive = setInterval(() => {
                safeEnqueue(encoder.encode(': keepalive\n\n'));
            }, SSE_KEEPALIVE_MS);
            keepalive.unref?.();

            const teardown = () => {
                if (closed) return;
                closed = true;
                clearInterval(keepalive);
                unsubscribe();
                try {
                    controller.close();
                } catch {
                }
            };
            cleanup = teardown;
            c.req.raw.signal.addEventListener('abort', teardown, { once: true });
            safeEnqueue(encoder.encode(`retry: 1500\nevent: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`));
        },
        cancel() {
            cleanup?.();
        },
    });

    return new Response(stream, { status: 200, headers: sseHeaders() });
});

function canonicalizeDbPath(filePath: string): string {
    if (filePath === ':memory:') return filePath;
    try {
        return realpathSync(filePath);
    } catch {
        return resolve(filePath);
    }
}

function sliceTailRawLog(raw: string, tailLines: number | null): string {
    if (tailLines === null || !raw) return raw;
    const lines = raw.split('\n');
    return lines.length > tailLines ? lines.slice(-tailLines).join('\n') : raw;
}

const NON_ACTIVE_STREAM_POLL_MS = 1_500;

// Per-run live log SSE stream
app.get('/api/runs/:id/stream', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);

    const expectedPidParam = c.req.query('expectedPid');
    if (expectedPidParam !== undefined) {
        const expectedPid = parsePositiveInteger(expectedPidParam);
        if (expectedPid === null || expectedPid !== process.pid) {
            return c.json({ error: 'gateway identity mismatch' }, 409);
        }
    }
    const expectedReadyAtParam = c.req.query('expectedReadyAt');
    if (expectedReadyAtParam !== undefined) {
        const expectedReadyAt = parsePositiveInteger(expectedReadyAtParam);
        const currentReadyAt = getGatewayHealth().lock.readyAt;
        if (expectedReadyAt === null || currentReadyAt === null || expectedReadyAt !== currentReadyAt) {
            return c.json({ error: 'gateway ready lock mismatch' }, 409);
        }
    }
    const expectedDbParam = c.req.query('expectedDb');
    if (expectedDbParam !== undefined) {
        if (!expectedDbParam.trim() || canonicalizeDbPath(expectedDbParam) !== canonicalizeDbPath(DB_FILE_PATH)) {
            return c.json({ error: 'database scope mismatch' }, 409);
        }
    }
    const tailParam = c.req.query('tail');
    const tailLines = tailParam !== undefined ? parsePositiveInteger(tailParam) : null;
    if (tailParam !== undefined && tailLines === null) {
        return c.json({ error: 'invalid tail' }, 400);
    }

    const run = await TaskRunService.getLogById(id);
    if (!run) return c.json({ error: 'not found' }, 404);

    const encoder = new TextEncoder();
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            let closed = false;
            let lastSeq = 0;
            const safeEnqueue = (chunk: Uint8Array) => {
                if (closed) return;
                try {
                    controller.enqueue(chunk);
                } catch {
                    teardown();
                }
            };
            let keepalive: ReturnType<typeof setInterval> | null = null;
            let dbPoll: ReturnType<typeof setInterval> | null = null;
            let unsubscribe: (() => void) | null = null;
            const teardown = () => {
                if (closed) return;
                closed = true;
                if (keepalive) clearInterval(keepalive);
                if (dbPoll) clearInterval(dbPoll);
                unsubscribe?.();
                try {
                    controller.close();
                } catch {
                }
            };
            cleanup = teardown;
            c.req.raw.signal.addEventListener('abort', teardown, { once: true });

            const sub = gatewayEvents.subscribeRunLog(id, (event: RunLogEvent | RunFinishedEvent) => {
                if (event.type === 'run:log') {
                    if (event.seq <= lastSeq) return;
                    lastSeq = event.seq;
                    safeEnqueue(formatSseFrame('log', event));
                    return;
                }
                void TaskRunService.getLogById(id).then((finalSlice) => {
                    const finalLog = finalSlice?.log ?? '';
                    const status = finalSlice?.status ?? event.status;
                    safeEnqueue(formatSseFrame('done', {
                        runId: id,
                        status,
                        presentation: presentRunLog(finalLog, status !== 'done'),
                        raw: finalLog,
                    }));
                    teardown();
                }).catch(() => {
                    safeEnqueue(formatSseFrame('done', { runId: id, status: event.status }));
                    teardown();
                });
            });
            unsubscribe = sub.unsubscribe;

            // Already finished in DB and not active in memory -> send final snapshot and close immediately
            if (!sub.active && run.status !== 'running') {
                const raw = sliceTailRawLog(run.log, tailLines);
                safeEnqueue(formatSseFrame('snapshot', {
                    runId: id,
                    status: run.status,
                    raw,
                }));
                safeEnqueue(formatSseFrame('done', {
                    runId: id,
                    status: run.status,
                    presentation: presentRunLog(run.log, run.status !== 'done'),
                    raw: run.log,
                }));
                teardown();
                return;
            }

            // Not active in memory (either finished in memory, externally updated via CLI/DB, or cross-process)
            if (!sub.active) {
                let lastSentDbLen = 0;
                let polling = false;
                const checkDbOnce = async (initialCheck: boolean) => {
                    if (closed || polling) return;
                    polling = true;
                    try {
                        const finalSlice = await TaskRunService.getLogById(id);
                        if (closed) return;
                        const finalLog = finalSlice?.log ?? run.log;
                        const finalStatus = finalSlice?.status ?? run.status;
                        if (!finalSlice || finalStatus !== 'running') {
                            const deltaOrTail = initialCheck
                                ? sliceTailRawLog(finalLog, tailLines)
                                : finalLog.slice(lastSentDbLen);
                            if (deltaOrTail || initialCheck) {
                                safeEnqueue(formatSseFrame('snapshot', {
                                    runId: id,
                                    status: finalStatus,
                                    raw: deltaOrTail,
                                }));
                            }
                            safeEnqueue(formatSseFrame('done', {
                                runId: id,
                                status: finalStatus,
                                presentation: presentRunLog(finalLog, finalStatus !== 'done'),
                                raw: finalLog,
                            }));
                            teardown();
                            return;
                        }
                        if (finalLog.length > lastSentDbLen) {
                            const chunk = initialCheck
                                ? sliceTailRawLog(finalLog, tailLines)
                                : finalLog.slice(lastSentDbLen);
                            lastSentDbLen = finalLog.length;
                            if (chunk) {
                                safeEnqueue(formatSseFrame('snapshot', {
                                    runId: id,
                                    status: finalStatus,
                                    raw: chunk,
                                }));
                            }
                        }
                    } catch {
                        if (closed) return;
                        if (sub.finished) {
                            safeEnqueue(formatSseFrame('done', { runId: id, status: run.status }));
                            teardown();
                        }
                    } finally {
                        polling = false;
                    }
                };
                keepalive = setInterval(() => {
                    safeEnqueue(encoder.encode(': keepalive\n\n'));
                }, SSE_KEEPALIVE_MS);
                keepalive.unref?.();
                dbPoll = setInterval(() => {
                    void checkDbOnce(false);
                }, NON_ACTIVE_STREAM_POLL_MS);
                dbPoll.unref?.();
                void checkDbOnce(true);
                return;
            }

            // Replay buffered lines
            if (sub.snapshot.length > 0) {
                const replay = tailLines !== null ? sub.snapshot.slice(-tailLines) : sub.snapshot;
                for (const entry of replay) {
                    lastSeq = Math.max(lastSeq, entry.seq);
                    safeEnqueue(formatSseFrame('log', entry));
                }
            } else if (run.log) {
                safeEnqueue(formatSseFrame('snapshot', {
                    runId: id,
                    status: run.status,
                    raw: sliceTailRawLog(run.log, tailLines),
                }));
            }

            keepalive = setInterval(() => {
                safeEnqueue(encoder.encode(': keepalive\n\n'));
            }, SSE_KEEPALIVE_MS);
            keepalive.unref?.();
        },
        cancel() {
            cleanup?.();
        },
    });

    return new Response(stream, { status: 200, headers: sseHeaders() });
});

// On-demand structured run log API
app.get('/api/runs/:id/log', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const tailLinesParam = c.req.query('tailLines');
    let tailLines: number | undefined;
    if (tailLinesParam !== undefined) {
        const parsed = parseNonNegativeInteger(tailLinesParam);
        if (parsed === null) {
            return c.json({ error: 'invalid tailLines' }, 400);
        }
        tailLines = parsed;
    }
    const includeRaw = c.req.query('includeRaw') !== '0';

    const slice = await TaskRunService.getLogById(id, tailLines !== undefined ? { tailLines } : {});
    if (!slice) return c.json({ error: 'not found' }, 404);

    let logText = slice.log;
    let live = false;
    let totalLength = slice.totalLength;
    let truncated = slice.truncated;

    if (slice.status === 'running') {
        const snapshot = gatewayEvents.getRunLogSnapshot(id);
        if (snapshot && snapshot.lines.length > 0) {
            live = snapshot.active;
            const lines = snapshot.lines.map((entry) => entry.line);
            const fullBuffered = lines.join('\n');
            totalLength = fullBuffered.length;
            if (tailLines !== undefined && lines.length > tailLines) {
                logText = tailLines === 0 ? '' : lines.slice(-tailLines).join('\n');
                truncated = true;
            } else {
                logText = fullBuffered;
                truncated = false;
            }
        }
    }

    return c.json({
        id: slice.id,
        taskId: slice.taskId,
        status: slice.status,
        sessionId: maskSessionId(slice.sessionId),
        resumable: isValidSessionId(slice.sessionId),
        totalLength,
        truncated,
        live,
        presentation: presentRunLog(logText, slice.status !== 'done'),
        ...(includeRaw ? { raw: logText } : {}),
    });
});

// Directory & OpenCode catalog endpoints
app.get('/api/filesystem/directories', (c) => {
    const requestedPath = c.req.query('path')?.trim() || homedir();
    try {
        validateTaskWorkingDirectory(requestedPath);
        return c.json({
            path: requestedPath,
            parent: dirname(requestedPath),
            home: homedir(),
            directories: listChildDirectories(requestedPath),
        });
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.get('/api/opencode/catalog', async (c) => {
    const cwd = c.req.query('cwd')?.trim();
    if (!cwd) return c.json({ error: 'cwd 不能为空' }, 400);
    try {
        return c.json(await loadOpenCodeCatalog(cwd));
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

// Overview & Task listing APIs
app.get('/api/overview', async (c) => {
    const requestedCwd = c.req.query('cwd') || '';
    const legacy = requestedCwd === LEGACY_PROJECT_FILTER;
    const cwd = legacy ? '' : requestedCwd;
    const [overview, templateStats] = await Promise.all([
        TaskService.dashboardOverview({
            ...(legacy ? { legacyCwd: true } : cwd ? { cwd } : {}),
            projectLimit: 1000,
        }),
        TaskTemplateService.stats(),
    ]);
    const savedConfig = safeReadConfigForDisplay();
    const activeCfg = runtimeConfig ?? savedConfig;
    return c.json({
        overview,
        templateStats,
        health: getGatewayHealth(),
        concurrency: {
            running: overview.global.activeExecution,
            limit: activeCfg.worker.maxConcurrency,
        },
        restartRequired: runtimeConfig !== null && !configsEqual(savedConfig, runtimeConfig),
    });
});

app.get('/api/tasks', async (c) => {
    const page = parsePositiveInteger(c.req.query('page') || '1');
    if (page === null) return c.json({ error: 'invalid page' }, 400);
    const limitParam = c.req.query('limit') || '50';
    const parsedLimit = parsePositiveInteger(limitParam);
    if (parsedLimit === null || parsedLimit > 200) return c.json({ error: 'invalid limit' }, 400);
    const statusParam = c.req.query('status') || '';
    const parsedStatus = statusParam ? parseTaskStatus(statusParam) : null;
    if (statusParam && !parsedStatus) return c.json({ error: 'invalid status' }, 400);

    const templateIdParam = c.req.query('templateId');
    const templateId = templateIdParam ? parsePositiveInteger(templateIdParam) : undefined;
    if (templateIdParam && templateId === null) return c.json({ error: 'invalid templateId' }, 400);

    const requestedCwd = c.req.query('cwd') || '';
    const legacy = requestedCwd === LEGACY_PROJECT_FILTER;
    const cwd = legacy ? '' : requestedCwd;
    const search = c.req.query('search')?.trim() || '';
    const agent = c.req.query('agent')?.trim() || '';
    const batchId = c.req.query('batchId')?.trim() || '';

    const listOptions: TaskListOptions = {
        limit: parsedLimit,
        offset: (page - 1) * parsedLimit,
        ...(parsedStatus === 'running'
            ? { activeExecution: true }
            : parsedStatus ? { status: parsedStatus } : {}),
        ...(legacy ? { legacyCwd: true } : cwd ? { cwd } : {}),
        ...(search ? { search } : {}),
        ...(agent ? { agent } : {}),
        ...(batchId ? { batchId } : {}),
        ...(templateId !== undefined ? { templateId: templateId ?? undefined } : {}),
    };

    const [tasks, total] = await Promise.all([
        TaskService.listCompact(listOptions),
        countFilteredTasks(listOptions),
    ]);
    const taskIds = tasks.map((task) => task.id);
    const latestRuns = await TaskRunService.getLatestMetaByTaskIds(taskIds);
    const runCountMap = new Map<number, number>();
    if (taskIds.length > 0) {
        const placeholders = taskIds.map(() => '?').join(',');
        const countRows = sqlite.prepare(
            `SELECT task_id AS taskId, COUNT(*) AS cnt FROM task_runs WHERE task_id IN (${placeholders}) GROUP BY task_id`,
        ).all(...taskIds) as Array<{ taskId: number; cnt: number }>;
        for (const row of countRows) {
            runCountMap.set(Number(row.taskId), Number(row.cnt));
        }
    }

    return c.json({
        tasks: tasks.map((task) => {
            const run = latestRuns.get(task.id);
            const runCount = runCountMap.get(task.id) ?? 0;
            const actualRetries = Math.max(0, runCount - 1);
            const displayStatus = task.status === 'cancelled' && run?.status === 'running'
                ? 'cancelling'
                : (task.status == null || task.status === 'pending') && run?.status === 'running'
                    ? 'running'
                    : (task.status ?? 'pending');
            return {
                ...task,
                actualRetries,
                displayStatus,
                latestRun: run
                    ? {
                        id: run.id,
                        status: run.status,
                        resumable: isValidSessionId(run.sessionId),
                        sessionId: maskSessionId(run.sessionId),
                        model: run.model,
                        variant: run.variant,
                        startedAt: run.startedAt,
                        finishedAt: run.finishedAt,
                    }
                    : null,
            };
        }),
        total,
        page,
        limit: parsedLimit,
        totalPages: Math.max(1, Math.ceil(total / parsedLimit)),
    });
});

// Queue statistics (supports optional cwd scope)
app.get('/api/stats', (c) => {
    const cwd = c.req.query('cwd')?.trim() || '';
    const params = cwd ? [cwd] : [];
    const whereClause = cwd ? 'WHERE cwd = ?' : '';
    const andClause = cwd ? 'AND cwd = ?' : '';
    const joinAndClause = cwd ? 'AND t.cwd = ?' : '';

    const byStatus: Record<string, number> = {};
    let total = 0;
    const statusRows = sqlite.prepare(
        `SELECT status, COUNT(*) AS c FROM tasks ${whereClause} GROUP BY status`,
    ).all(...params) as Array<{ status: string | null; c: number }>;
    for (const row of statusRows) {
        const count = Number(row.c ?? 0);
        const key = String(row.status ?? 'pending');
        byStatus[key] = (byStatus[key] ?? 0) + count;
        total += count;
    }

    const avgRow = sqlite.prepare(
        `SELECT AVG((finished_at - started_at) * 1000) AS ms FROM tasks WHERE started_at > 0 AND finished_at >= started_at ${andClause}`,
    ).get(...params) as { ms: number | null } | undefined;

    const runStmt = sqlite.prepare(
        `SELECT r.started_at AS startedAt, r.finished_at AS finishedAt, r.status AS status
         FROM task_runs r JOIN tasks t ON t.id = r.task_id
         WHERE r.started_at > 0 ${joinAndClause}`,
    );

    // 扫描全量 run（流式迭代，无截断导致历史峰值下降）：
    // - 跨秒区间 (end > s) 进入扫描线；
    // - 同秒完成的短任务 (end <= s) 仅叠加在严格覆盖该秒的区间 (s < t < end) 上，
    //   避免把同秒内先后串行的 (10.1-10.2) 与 (10.8-11.4) 误判为并发 2。
    const points: Array<{ t: number; delta: number }> = [];
    const instantSeconds = new Set<number>();
    const nowMs = Date.now();
    let hasAnyRun = false;
    for (const rawRow of runStmt.iterate(...params)) {
        const row = rawRow as { startedAt: number; finishedAt: number | null; status: string | null };
        hasAnyRun = true;
        const s = Number(row.startedAt) * 1000;
        const finished = row.finishedAt ? Number(row.finishedAt) * 1000 : 0;
        const end = finished || (row.status === 'running' ? nowMs : s);
        if (end > s) {
            points.push({ t: s, delta: 1 });
            points.push({ t: end, delta: -1 });
        } else {
            instantSeconds.add(s);
        }
    }
    points.sort((a, b) => a.t - b.t || a.delta - b.delta);
    let cur = 0;
    let peakConcurrency = hasAnyRun ? 1 : 0;
    const sortedInstants = [...instantSeconds].sort((a, b) => a - b);
    let instantIdx = 0;
    let pIdx = 0;
    while (pIdx < points.length) {
        const currentT = points[pIdx].t;
        // 处理所有严格位于上一事件点与当前事件点之间的瞬时点，以及在当前事件点处先结算完结 (-1) 后的严格覆盖并发
        while (instantIdx < sortedInstants.length && sortedInstants[instantIdx] < currentT) {
            if (cur + 1 > peakConcurrency) peakConcurrency = cur + 1;
            instantIdx += 1;
        }
        // 先应用同一时间戳的所有结束事件 (-1)
        while (pIdx < points.length && points[pIdx].t === currentT && points[pIdx].delta < 0) {
            cur += points[pIdx].delta;
            pIdx += 1;
        }
        // 此时 cur 恰好等于严格跨越 currentT（即 start < currentT < end）的活跃区间数
        while (instantIdx < sortedInstants.length && sortedInstants[instantIdx] === currentT) {
            if (cur + 1 > peakConcurrency) peakConcurrency = cur + 1;
            instantIdx += 1;
        }
        // 再应用同一时间戳的开始事件 (+1)
        while (pIdx < points.length && points[pIdx].t === currentT) {
            cur += points[pIdx].delta;
            pIdx += 1;
        }
        if (cur > peakConcurrency) peakConcurrency = cur;
    }

    const runningRow = sqlite.prepare(
        `SELECT COUNT(*) AS c FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE r.status = 'running' ${joinAndClause}`,
    ).get(...params) as { c: number } | undefined;

    return c.json({
        byStatus,
        total,
        running: Number(runningRow?.c ?? 0),
        peakConcurrency,
        avgDurationMs: Math.round(Number(avgRow?.ms ?? 0)),
    });
});

// Lookup latest scheduled task run by OpenCode session ID (supports optional ?cwd= scope)
app.get('/api/runs/by-session/:sessionId', (c) => {
    const sessionId = c.req.param('sessionId')?.trim() || '';
    if (!isValidSessionId(sessionId)) {
        return c.json({ error: 'invalid sessionId' }, 400);
    }
    const cwd = c.req.query('cwd')?.trim() || '';
    const sqlQuery = cwd
        ? `SELECT r.id AS runId, r.task_id AS taskId, r.status AS runStatus, r.finished_at AS runFinishedAt,
                  t.template_id AS templateId, t.cwd AS cwd, t.metadata AS metadata, t.status AS taskStatus
           FROM task_runs r
           JOIN tasks t ON t.id = r.task_id
           WHERE r.session_id = ? AND t.cwd = ?
           ORDER BY r.id DESC
           LIMIT 1`
        : `SELECT r.id AS runId, r.task_id AS taskId, r.status AS runStatus, r.finished_at AS runFinishedAt,
                  t.template_id AS templateId, t.cwd AS cwd, t.metadata AS metadata, t.status AS taskStatus
           FROM task_runs r
           JOIN tasks t ON t.id = r.task_id
           WHERE r.session_id = ?
           ORDER BY r.id DESC
           LIMIT 1`;
    const row = (cwd
        ? sqlite.prepare(sqlQuery).get(sessionId, cwd)
        : sqlite.prepare(sqlQuery).get(sessionId)) as {
            runId: number;
            taskId: number;
            runStatus: string | null;
            runFinishedAt: number | null;
            templateId: number | null;
            cwd: string | null;
            metadata: string | null;
            taskStatus: string | null;
        } | undefined;
    if (!row) return c.json({ error: 'not found' }, 404);
    const templateId = row.templateId != null && Number(row.templateId) > 0 ? Number(row.templateId) : null;
    const taskStatus = row.taskStatus ?? null;
    const runStatus = row.runStatus
        ?? (row.runFinishedAt != null && Number(row.runFinishedAt) > 0
            ? (taskStatus === 'done' ? 'done' : 'failed')
            : 'running');
    return c.json({
        runId: Number(row.runId),
        taskId: Number(row.taskId),
        templateId,
        cwd: row.cwd ?? null,
        metadata: parseTaskMetadata(row.metadata),
        status: runStatus,
        runStatus,
        taskStatus,
    });
});

// List scheduled templates (supports optional cwd / enabled / limit / offset / page filters)
app.get('/api/templates', async (c) => {
    const cwd = c.req.query('cwd')?.trim() || undefined;
    const enabledParam = c.req.query('enabled');
    let enabled: boolean | undefined;
    if (enabledParam === 'true' || enabledParam === '1') enabled = true;
    else if (enabledParam === 'false' || enabledParam === '0') enabled = false;
    else if (enabledParam !== undefined && enabledParam !== '') {
        return c.json({ error: 'invalid enabled filter' }, 400);
    }

    const limitParam = c.req.query('limit') || '200';
    const limit = parsePositiveInteger(limitParam);
    if (limit === null || limit > 500) return c.json({ error: 'invalid limit' }, 400);

    const offsetParam = c.req.query('offset');
    const pageParam = c.req.query('page');
    let offset = 0;
    let page = 1;
    if (offsetParam !== undefined && offsetParam !== '') {
        const parsedOffset = parseNonNegativeInteger(offsetParam);
        if (parsedOffset === null) return c.json({ error: 'invalid offset' }, 400);
        offset = parsedOffset;
        page = Math.floor(offset / limit) + 1;
    } else if (pageParam !== undefined && pageParam !== '') {
        const parsedPage = parsePositiveInteger(pageParam);
        if (parsedPage === null) return c.json({ error: 'invalid page' }, 400);
        page = parsedPage;
        offset = (page - 1) * limit;
    }

    const [templates, total] = await Promise.all([
        TaskTemplateService.listFiltered({ cwd, enabled, limit, offset }),
        TaskTemplateService.countFiltered({ cwd, enabled }),
    ]);
    return c.json({
        templates,
        total,
        page,
        limit,
        offset,
        totalPages: Math.max(1, Math.ceil(total / limit)),
    });
});

// Task mutations & batch APIs
app.post('/api/tasks', async (c) => {
    try {
        const task = await TaskService.add(parseTaskPayload(await c.req.json()));
        gatewayEvents.emitTaskChanged({
            taskId: task.id,
            cwd: task.cwd,
            status: task.status,
            reason: 'created',
        });
        gatewayEvents.requestWake('dashboard:task:add');
        return c.json({ success: true, task }, 201);
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.post('/api/tasks/batch/retry', async (c) => {
    try {
        const raw: unknown = await c.req.json();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return c.json({ error: '请求内容必须是对象' }, 400);
        }
        const body = raw as Record<string, unknown>;
        if (typeof body.batchId === 'string' && body.batchId.trim()) {
            const batchId = normalizeTaskBatchId(body.batchId);
            if (!batchId) return c.json({ error: 'invalid batchId' }, 400);
            const affectedRows = await db
                .select({ id: schema.tasks.id, cwd: schema.tasks.cwd })
                .from(schema.tasks)
                .where(batchIdMatchCondition(batchId));
            const retriedCount = await TaskService.retryBatch(batchId);
            if (retriedCount > 0) {
                emitScopedTaskBatchChanged(affectedRows, 'batch_retried');
                gatewayEvents.requestWake('dashboard:task:batch_retry');
            }
            return c.json({ success: true, retriedCount });
        }
        const ids = parseIdArray(body.ids);
        const result = await TaskService.retryIds(ids);
        if (result.retriedIds.length > 0) {
            const affectedRows = await db
                .select({ id: schema.tasks.id, cwd: schema.tasks.cwd })
                .from(schema.tasks)
                .where(inArray(schema.tasks.id, result.retriedIds));
            emitScopedTaskBatchChanged(affectedRows, 'batch_retried');
            gatewayEvents.requestWake('dashboard:task:batch_retry');
        }
        return c.json({
            success: true,
            ...result,
        });
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.post('/api/tasks/batch/cancel', async (c) => {
    try {
        const raw: unknown = await c.req.json();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return c.json({ error: '请求内容必须是对象' }, 400);
        }
        const ids = parseIdArray((raw as Record<string, unknown>).ids);
        const beforeRows = ids.length > 0
            ? await db.select().from(schema.tasks).where(inArray(schema.tasks.id, ids))
            : [];
        const beforeMap = new Map(beforeRows.map((row) => [row.id, row]));
        const result = await TaskService.cancelBatch(ids, {
            onCascadedDeadLetter: notifyCascadedDeadLetters,
        });
        if (result.cancelledCount > 0) {
            const cancelledRows = await db
                .select()
                .from(schema.tasks)
                .where(inArray(schema.tasks.id, result.cancelledIds));
            emitScopedTaskBatchChanged(cancelledRows, 'batch_cancelled');
            for (const task of cancelledRows) {
                const prev = beforeMap.get(task.id);
                // running 任务由 Worker 终止子进程后统一派发 task.cancelled；非 running 任务在此直接派发。
                if (prev?.status !== 'running') {
                    void dispatchTaskWebhook(buildTaskWebhookPayload(
                        'task.cancelled',
                        task,
                        { id: null, sessionId: null, status: 'failed' },
                        '任务已取消',
                    ));
                }
            }
        }
        return c.json({ success: true, ...result });
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.post('/api/tasks/batch/delete', async (c) => {
    try {
        const raw: unknown = await c.req.json();
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return c.json({ error: '请求内容必须是对象' }, 400);
        }
        const ids = parseIdArray((raw as Record<string, unknown>).ids);
        const beforeRows = ids.length > 0
            ? await db.select({ id: schema.tasks.id, cwd: schema.tasks.cwd })
                .from(schema.tasks)
                .where(inArray(schema.tasks.id, ids))
            : [];
        const cwdById = new Map(beforeRows.map((row) => [row.id, row.cwd]));
        const result = await TaskService.deleteBatch(ids);
        if (result.deletedCount > 0) {
            emitScopedTaskBatchChanged(
                result.deletedIds.map((id) => ({ id, cwd: cwdById.get(id) })),
                'batch_deleted',
            );
        }
        return c.json({ success: true, ...result });
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.put('/api/tasks/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    try {
        const input = parseTaskPayload(await c.req.json());
        const task = await TaskService.update(id, editableTaskPayload(input), {
            onExhaustedDeadLetter: (deadLettered) => {
                void dispatchTaskWebhook(buildTaskWebhookPayload(
                    'task.dead_letter',
                    deadLettered,
                    { id: null, sessionId: null, status: 'failed' },
                    deadLettered.resultLog ?? '重试预算调整后已耗尽',
                ));
            },
            onCascadedDeadLetter: notifyCascadedDeadLetters,
        });
        if (task) {
            gatewayEvents.emitTaskChanged({
                taskId: task.id,
                cwd: task.cwd,
                status: task.status,
                reason: 'updated',
            });
            return c.json({ success: true, task });
        }
        return await TaskService.getById(id)
            ? c.json({ error: 'task status does not allow editing' }, 409)
            : c.json({ error: 'not found' }, 404);
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.post('/api/tasks/:id/clone', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    try {
        const rawText = await c.req.text();
        const rawBody: unknown = rawText.trim() ? JSON.parse(rawText) : {};
        const overrides = parseCloneOverrides(rawBody);
        const task = await TaskService.clone(id, overrides);
        if (!task) return c.json({ error: 'not found' }, 404);
        gatewayEvents.emitTaskChanged({
            taskId: task.id,
            cwd: task.cwd,
            status: task.status,
            reason: 'cloned',
        });
        gatewayEvents.requestWake('dashboard:task:clone');
        return c.json({ success: true, task }, 201);
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.get('/api/tasks/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const task = await TaskService.getById(id);
    if (!task) return c.json({ error: 'not found' }, 404);

    const { tasks } = schema;
    const [runs, upstream, downstream] = await Promise.all([
        TaskRunService.listMeta({ taskId: id, limit: 100, includePreview: false }),
        task.dependsOn
            ? db.select({ id: tasks.id, name: tasks.name, status: tasks.status })
                .from(tasks)
                .where(eq(tasks.id, task.dependsOn))
                .get()
            : Promise.resolve(undefined),
        db.select({ id: tasks.id, name: tasks.name, status: tasks.status })
            .from(tasks)
            .where(eq(tasks.dependsOn, id))
            .orderBy(asc(tasks.id))
            .limit(20),
    ]);

    return c.json({
        ...task,
        _resultPresentation: task.resultLog ? presentRunLog(task.resultLog, task.status !== 'done') : null,
        _runs: runs.map((run) => ({
            ...run,
            sessionId: maskSessionId(run.sessionId),
            resumable: isValidSessionId(run.sessionId),
        })),
        _dependency: {
            upstream: upstream ?? null,
            downstream,
        },
    });
});

app.get('/api/runs/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const run = await TaskRunService.getById(id);
    if (!run) return c.json({ error: 'not found' }, 404);
    const { log: _ignored, ...meta } = run;
    return c.json({
        ...meta,
        sessionId: maskSessionId(run.sessionId),
        resumable: isValidSessionId(run.sessionId),
        hasLog: Boolean(run.log && run.log.length > 0),
        logLength: run.log?.length ?? 0,
    });
});

app.get('/api/runs/:id/session-command', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const run = await TaskRunService.getById(id);
    if (!run) return c.json({ error: 'not found' }, 404);
    if (!isValidSessionId(run.sessionId)) return c.json({ error: 'session unavailable' }, 409);
    const metadata = findRunCommandMetadata(run.log);
    const task = metadata ? null : await TaskService.getById(run.taskId);
    return c.json({
        command: sessionCommand(run.sessionId, {
            executable: metadata?.executable ?? openCodeExecutable(),
            cwd: metadata?.cwd ?? task?.cwd ?? null,
        }),
    });
});

app.get('/api/gateway/status', async (c) => {
    const savedConfig = safeReadConfigForDisplay({ fresh: true });
    const managed = await canRestartCurrentGateway();
    return c.json({
        pid: process.pid,
        managed,
        ready: managed && getGatewayHealth().status === 'ok',
        restartRequired: runtimeConfig === null || !configsEqual(savedConfig, runtimeConfig),
    });
});

app.get('/api/templates/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const template = await TaskTemplateService.getById(id);
    if (!template) return c.json({ error: 'not found' }, 404);
    return c.json(template);
});

app.post('/api/templates', async (c) => {
    try {
        const input = parseTemplatePayload(await c.req.json());
        const template = await TaskTemplateService.create(input);
        gatewayEvents.emitTemplateChanged({ templateId: template.id, cwd: template.cwd, reason: 'created' });
        return c.json({ success: true, template }, 201);
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.put('/api/templates/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    try {
        const prev = await TaskTemplateService.getById(id);
        const input = parseTemplatePayload(await c.req.json());
        const template = await TaskTemplateService.update(id, input);
        if (template) {
            if (prev?.cwd && prev.cwd !== template.cwd) {
                gatewayEvents.emitTemplateChanged({ templateId: template.id, cwd: prev.cwd, reason: 'updated' });
            }
            gatewayEvents.emitTemplateChanged({ templateId: template.id, cwd: template.cwd, reason: 'updated' });
            return c.json({ success: true, template });
        }
        return c.json({ error: 'not found' }, 404);
    } catch (error) {
        return c.json({
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.post('/api/tasks/:id/retry', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const task = await TaskService.retry(id);
    if (task) {
        gatewayEvents.emitTaskChanged({ taskId: task.id, cwd: task.cwd, status: task.status, reason: 'retried' });
        gatewayEvents.requestWake('dashboard:task:retry');
        return c.json({ success: true });
    }
    return await TaskService.getById(id)
        ? c.json({ error: 'task status does not allow retry' }, 409)
        : c.json({ error: 'not found' }, 404);
});

app.post('/api/tasks/:id/cancel', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const prev = await TaskService.getById(id);
    const task = await TaskService.cancel(id, {
        onCascadedDeadLetter: notifyCascadedDeadLetters,
    });
    if (task) {
        gatewayEvents.emitTaskChanged({ taskId: task.id, cwd: task.cwd, status: task.status, reason: 'cancelled' });
        if (prev?.status !== 'running') {
            void dispatchTaskWebhook(buildTaskWebhookPayload(
                'task.cancelled',
                task,
                { id: null, sessionId: null, status: 'failed' },
                '任务已取消',
            ));
        }
        return c.json({ success: true });
    }
    return await TaskService.getById(id)
        ? c.json({ error: 'task status does not allow cancellation' }, 409)
        : c.json({ error: 'not found' }, 404);
});

app.delete('/api/tasks/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    try {
        const existing = await TaskService.getById(id);
        const deleted = await TaskService.delete(id);
        if (deleted) {
            gatewayEvents.emitTaskChanged({ taskId: id, cwd: existing?.cwd ?? null, reason: 'deleted' });
            return c.json({ success: true });
        }
        return c.json({ error: 'not found' }, 404);
    } catch (error) {
        if (error instanceof TaskDeletionConflictError) {
            return c.json({ error: error.message }, 409);
        }
        throw error;
    }
});

app.post('/api/templates/:id/enable', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const result = await TaskTemplateService.enable(id);
    if (result) {
        gatewayEvents.emitTemplateChanged({ templateId: id, cwd: result.cwd, reason: 'enabled' });
        return c.json({ success: true });
    }
    return c.json({ error: 'not found' }, 404);
});

app.post('/api/templates/:id/disable', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const result = await TaskTemplateService.disable(id);
    if (result) {
        gatewayEvents.emitTemplateChanged({ templateId: id, cwd: result.cwd, reason: 'disabled' });
        return c.json({ success: true });
    }
    return c.json({ error: 'not found' }, 404);
});

app.delete('/api/templates/:id', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const existing = await TaskTemplateService.getById(id);
    const deleted = await TaskTemplateService.delete(id);
    if (deleted) {
        gatewayEvents.emitTemplateChanged({ templateId: id, cwd: existing?.cwd ?? null, reason: 'deleted' });
        return c.json({ success: true });
    }
    return c.json({ error: 'not found' }, 404);
});

app.post('/api/templates/:id/trigger', async (c) => {
    const id = parsePositiveInteger(c.req.param('id'));
    if (id === null) return c.json({ error: 'invalid id' }, 400);
    const task = await triggerTaskFromTemplate(id);
    if (task) {
        gatewayEvents.emitTaskChanged({ taskId: task.id, cwd: task.cwd, status: task.status, reason: 'triggered' });
        gatewayEvents.emitTemplateChanged({ templateId: id, cwd: task.cwd, reason: 'triggered' });
        gatewayEvents.requestWake('dashboard:template:trigger');
        return c.json({ success: true, taskId: task.id });
    }
    return c.json({ error: 'not found' }, 404);
});

// Fixed PUT /api/config: reads request body first, then synchronously loads/merges/validates/writes to prevent lost updates
app.put('/api/config', async (c) => {
    try {
        const rawBody: unknown = await c.req.json();
        if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
            throw new Error('请求内容必须是对象');
        }
        const body = rawBody as Record<string, unknown>;
        const section = (name: string): Record<string, unknown> => {
            const value = body[name];
            if (value === undefined) return {};
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                throw new Error(`${name} 必须是对象`);
            }
            return value as Record<string, unknown>;
        };
        const bodyWorker = section('worker');
        const bodyScheduler = section('scheduler');
        const bodyWatchdog = section('watchdog');
        const bodyDashboard = section('dashboard');

        const current = loadConfig();
        const merged = {
            configVersion: 2 as const,
            worker: { ...current.worker, ...bodyWorker },
            scheduler: { ...current.scheduler, ...bodyScheduler },
            watchdog: { ...current.watchdog, ...bodyWatchdog },
            dashboard: { ...current.dashboard, ...bodyDashboard },
        };
        const savedConfig = validateConfig(merged);
        writeConfig(savedConfig);
        return c.json({
            success: true,
            restartRequired: runtimeConfig === null || !configsEqual(savedConfig, runtimeConfig),
            managed: await canRestartCurrentGateway(),
        });
    } catch (error) {
        return c.json({
            success: false,
            error: error instanceof Error ? error.message : String(error),
        }, 400);
    }
});

app.post('/api/gateway/restart', async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => null);
    const confirmation = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>).confirmation
        : undefined;
    if (confirmation !== 'RESTART') {
        return c.json({ error: 'confirmation must be RESTART' }, 400);
    }
    if (restartScheduled) return c.json({ error: 'restart already scheduled' }, 409);
    if (!await canRestartCurrentGateway(true)) {
        return c.json({ error: '当前 Gateway 不是由匹配运行作用域的 PM2 进程托管，无法从网页安全重启' }, 409);
    }
    if (restartScheduled) return c.json({ error: 'restart already scheduled' }, 409);

    restartScheduled = true;
    const previousPid = process.pid;
    setTimeout(() => {
        process.kill(previousPid, 'SIGTERM');
    }, 500);
    return c.json({ success: true, previousPid }, 202);
});

app.post('/api/database/clear', async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => null);
    const confirmation = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>).confirmation
        : undefined;
    if (confirmation !== 'CLEAR') {
        return c.json({ success: false, error: 'confirmation must be CLEAR' }, 400);
    }
    try {
        const result = DatabaseMaintenanceService.clear({ allowCurrentGateway: true });
        gatewayEvents.emitTaskChanged({ reason: 'database_cleared', broadcast: true });
        gatewayEvents.emitTemplateChanged({ reason: 'database_cleared', broadcast: true });
        return c.json({ success: true, ...result });
    } catch (error) {
        const status = error instanceof DatabaseMaintenanceConflictError ? 409 : 500;
        return c.json({
            success: false,
            error: error instanceof Error ? error.message : String(error),
        }, status);
    }
});

// SSR: Task workbench (/)
app.get('/', async (c) => {
    const locale = resolveLocale(c);
    const page = parsePositiveInteger(c.req.query('page') || '1');
    if (page === null) return c.text('invalid page', 400);
    const statusFilter = c.req.query('status') || '';
    const parsedStatus = statusFilter ? parseTaskStatus(statusFilter) : null;
    if (statusFilter && !parsedStatus) return c.text('invalid status', 400);

    const templateIdParam = c.req.query('templateId');
    const templateIdFilter = templateIdParam ? parsePositiveInteger(templateIdParam) : null;
    if (templateIdParam && templateIdFilter === null) return c.text('invalid templateId', 400);

    const requestedCwd = c.req.query('cwd') || '';
    const legacyProjectFilter = requestedCwd === LEGACY_PROJECT_FILTER;
    const cwdFilter = legacyProjectFilter ? '' : requestedCwd;
    const projectFilter = legacyProjectFilter ? LEGACY_PROJECT_FILTER : cwdFilter;
    const search = c.req.query('search')?.trim() || '';
    const agentFilter = c.req.query('agent')?.trim() || '';
    const batchFilter = c.req.query('batchId')?.trim() || '';

    const limit = 50;
    const offset = (page - 1) * limit;
    const listOptions: TaskListOptions = {
        limit,
        offset,
        ...(parsedStatus === 'running'
            ? { activeExecution: true }
            : parsedStatus ? { status: parsedStatus } : {}),
        ...(legacyProjectFilter ? { legacyCwd: true } : cwdFilter ? { cwd: cwdFilter } : {}),
        ...(search ? { search } : {}),
        ...(agentFilter ? { agent: agentFilter } : {}),
        ...(batchFilter ? { batchId: batchFilter } : {}),
        ...(templateIdFilter ? { templateId: templateIdFilter } : {}),
    };

    const hasExtraFilters = Boolean(search || agentFilter || batchFilter || templateIdFilter);

    const [tasks, sidebar, extraFilteredTotal] = await Promise.all([
        TaskService.listCompact(listOptions),
        loadSidebarContext(projectFilter),
        hasExtraFilters ? countFilteredTasks(listOptions) : Promise.resolve<number | null>(null),
    ]);

    const scoped = sidebar.overview.scoped;
    const filteredTotal = extraFilteredTotal !== null
        ? extraFilteredTotal
        : parsedStatus === 'running'
            ? scoped.activeExecution
            : parsedStatus
                ? Number(scoped[parsedStatus] ?? 0)
                : scoped.total;

    const totalPages = Math.max(1, Math.ceil(filteredTotal / limit));
    if (page > totalPages) {
        const params = new URLSearchParams({ page: String(totalPages) });
        if (statusFilter) params.set('status', statusFilter);
        if (projectFilter) params.set('cwd', projectFilter);
        if (search) params.set('search', search);
        if (agentFilter) params.set('agent', agentFilter);
        if (batchFilter) params.set('batchId', batchFilter);
        if (templateIdFilter) params.set('templateId', String(templateIdFilter));
        return c.redirect(`/?${params.toString()}`);
    }

    const depIds = [...new Set(
        tasks
            .map((task) => task.dependsOn)
            .filter((dep): dep is number => typeof dep === 'number' && dep > 0),
    )];
    const { tasks: tasksTable } = schema;

    const activeBatchRows = sidebar.overview.global.activeExecution > 0
        ? sqlite.query(`
            SELECT batch_id AS batchId FROM tasks
            WHERE status = 'running' AND batch_id IS NOT NULL
            UNION
            SELECT t.batch_id AS batchId FROM task_runs r
            JOIN tasks t ON t.id = r.task_id
            WHERE r.status = 'running' AND t.batch_id IS NOT NULL
            LIMIT 100
        `).all() as Array<{ batchId: string | null }>
        : [];

    const agentFacetRows = legacyProjectFilter
        ? sqlite.query(`
            SELECT DISTINCT agent FROM tasks
            WHERE cwd IS NULL OR trim(cwd) = ''
            ORDER BY agent LIMIT 200
        `).all() as Array<{ agent: string | null }>
        : cwdFilter
            ? sqlite.query(`
                SELECT DISTINCT agent FROM tasks
                WHERE cwd = ?
                ORDER BY agent LIMIT 200
            `).all(cwdFilter) as Array<{ agent: string | null }>
            : sqlite.query(`
                SELECT DISTINCT agent FROM tasks
                ORDER BY agent LIMIT 200
            `).all() as Array<{ agent: string | null }>;

    const batchFacetRows = legacyProjectFilter
        ? sqlite.query(`
            SELECT DISTINCT batch_id AS batchId FROM tasks
            WHERE (cwd IS NULL OR trim(cwd) = '')
              AND batch_id IS NOT NULL AND trim(batch_id, ?) != ''
            ORDER BY batch_id LIMIT 200
        `).all(TASK_BATCH_TRIM_CHARACTERS) as Array<{ batchId: string | null }>
        : cwdFilter
            ? sqlite.query(`
                SELECT DISTINCT batch_id AS batchId FROM tasks
                WHERE cwd = ?
                  AND batch_id IS NOT NULL AND trim(batch_id, ?) != ''
                ORDER BY batch_id LIMIT 200
            `).all(cwdFilter, TASK_BATCH_TRIM_CHARACTERS) as Array<{ batchId: string | null }>
            : sqlite.query(`
                SELECT DISTINCT batch_id AS batchId FROM tasks
                WHERE batch_id IS NOT NULL AND trim(batch_id, ?) != ''
                ORDER BY batch_id LIMIT 200
            `).all(TASK_BATCH_TRIM_CHARACTERS) as Array<{ batchId: string | null }>;

    const [latestRuns, depRows] = await Promise.all([
        TaskRunService.getLatestMetaByTaskIds(tasks.map((task) => task.id)),
        depIds.length > 0
            ? db.select({ id: tasksTable.id, status: tasksTable.status })
                .from(tasksTable)
                .where(inArray(tasksTable.id, depIds))
            : Promise.resolve([]),
    ]);

    const dependencyStatuses = new Map<number, string | null>(
        depRows.map((row) => [row.id, row.status]),
    );
    const activeBatchIds = new Set<string>();
    for (const row of activeBatchRows) {
        const b = row.batchId?.trim();
        if (b) activeBatchIds.add(b);
    }

    const agentSet = new Set<string>();
    const batchSet = new Set<string>();
    for (const row of agentFacetRows) {
        const a = row.agent?.trim();
        if (a) agentSet.add(a);
    }
    for (const row of batchFacetRows) {
        const b = row.batchId?.trim();
        if (b) batchSet.add(b);
    }
    if (agentFilter) agentSet.add(agentFilter);
    if (batchFilter) batchSet.add(batchFilter);

    const view = renderTasksView({
        locale,
        tasks,
        latestRuns,
        activeBatchIds,
        dependencyStatuses,
        overview: sidebar.overview,
        statusFilter,
        projectFilter,
        cwdFilter,
        legacyProjectFilter,
        search,
        agentFilter,
        batchFilter,
        templateIdFilter,
        availableAgents: [...agentSet].sort(),
        availableBatches: [...batchSet].sort(),
        page,
        totalPages,
        filteredTotal,
    });

    return c.html(renderLayout({
        locale,
        activeTab: 'tasks',
        title: view.title,
        topbar: view.topbar,
        body: view.body,
        sidebar,
    }));
});

// SSR: Scheduled templates (/templates)
app.get('/templates', async (c) => {
    const locale = resolveLocale(c);
    const page = parsePositiveInteger(c.req.query('page') || '1');
    if (page === null) return c.text('invalid page', 400);
    const cwdFilter = c.req.query('cwd') || '';
    const limit = 50;
    const offset = (page - 1) * limit;

    const [templates, templateStats, sidebar] = await Promise.all([
        TaskTemplateService.list(limit, offset),
        TaskTemplateService.stats(),
        loadSidebarContext(cwdFilter),
    ]);
    const totalPages = Math.max(1, Math.ceil(templateStats.total / limit));
    if (page > totalPages) return c.redirect(`/templates?page=${totalPages}`);

    const view = renderTemplatesView({
        locale,
        templates,
        templateStats,
        overview: sidebar.overview,
        cwdFilter: cwdFilter === LEGACY_PROJECT_FILTER ? '' : cwdFilter,
        page,
        totalPages,
    });

    return c.html(renderLayout({
        locale,
        activeTab: 'templates',
        topbar: view.topbar,
        body: view.body,
        sidebar,
    }));
});

// SSR: Execution runs (/runs) - zero inline logs!
app.get('/runs', async (c) => {
    const locale = resolveLocale(c);
    const page = parsePositiveInteger(c.req.query('page') || '1');
    if (page === null) return c.text('invalid page', 400);
    const statusParam = c.req.query('status') || '';
    const parsedStatus = statusParam ? parseRunStatus(statusParam) : null;
    if (statusParam && !parsedStatus) return c.text('invalid status', 400);
    const requestedCwd = c.req.query('cwd') || '';
    const legacyProjectFilter = requestedCwd === LEGACY_PROJECT_FILTER;
    const cwdFilter = legacyProjectFilter ? '' : requestedCwd;
    const projectFilter = legacyProjectFilter ? LEGACY_PROJECT_FILTER : cwdFilter;

    const limit = 50;
    const offset = (page - 1) * limit;
    const { taskRuns, tasks } = schema;

    const projectCondition = legacyProjectFilter
        ? or(isNull(tasks.cwd), eq(tasks.cwd, ''))!
        : cwdFilter
            ? eq(tasks.cwd, cwdFilter)
            : null;
    const countConditions: SQL[] = [];
    if (parsedStatus) countConditions.push(eq(taskRuns.status, parsedStatus));
    if (projectCondition) countConditions.push(projectCondition);

    const countQuery = projectCondition
        ? db.select({ count: sql<number>`count(*)` }).from(taskRuns).innerJoin(tasks, eq(taskRuns.taskId, tasks.id)).$dynamic()
        : db.select({ count: sql<number>`count(*)` }).from(taskRuns).$dynamic();
    const allCountQuery = projectCondition
        ? db.select({ count: sql<number>`count(*)` }).from(taskRuns).innerJoin(tasks, eq(taskRuns.taskId, tasks.id)).where(projectCondition)
        : db.select({ count: sql<number>`count(*)` }).from(taskRuns);

    const [runMetas, totalRow, allTotalRow, sidebar] = await Promise.all([
        TaskRunService.listMeta({
            limit,
            offset,
            includePreview: false,
            ...(parsedStatus ? { status: parsedStatus } : {}),
            ...(legacyProjectFilter ? { legacyCwd: true } : cwdFilter ? { cwd: cwdFilter } : {}),
        }),
        countConditions.length > 0 ? countQuery.where(and(...countConditions)).get() : countQuery.get(),
        parsedStatus ? allCountQuery.get() : Promise.resolve(null),
        loadSidebarContext(projectFilter),
    ]);

    const total = Number(totalRow?.count ?? 0);
    const allTotal = parsedStatus ? Number(allTotalRow?.count ?? 0) : total;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    if (page > totalPages) {
        const params = new URLSearchParams({ page: String(totalPages) });
        if (statusParam) params.set('status', statusParam);
        if (projectFilter) params.set('cwd', projectFilter);
        return c.redirect(`/runs?${params.toString()}`);
    }

    const taskIds = [...new Set(runMetas.map((r) => r.taskId))];
    const taskInfoRows = taskIds.length > 0
        ? await db.select({ id: tasks.id, name: tasks.name, agent: tasks.agent, cwd: tasks.cwd })
            .from(tasks)
            .where(inArray(tasks.id, taskIds))
        : [];
    const taskInfoMap = new Map(taskInfoRows.map((row) => [row.id, row]));

    const runs: RunListRow[] = runMetas.map((meta) => {
        const info = taskInfoMap.get(meta.taskId);
        return {
            ...meta,
            taskName: info?.name ?? `#${meta.taskId}`,
            taskAgent: info?.agent ?? '—',
            taskCwd: info?.cwd ?? null,
        };
    });

    const view = renderRunsView({
        locale,
        runs,
        cwdFilter: projectFilter,
        statusFilter: statusParam,
        page,
        totalPages,
        total,
        allTotal,
    });

    return c.html(renderLayout({
        locale,
        activeTab: 'runs',
        topbar: view.topbar,
        body: view.body,
        sidebar,
    }));
});

// SSR: System & Health (/system)
app.get('/system', async (c) => {
    const locale = resolveLocale(c);
    const config = safeReadConfigForDisplay({ fresh: true });
    const activeConfig = runtimeConfig ?? config;
    const restartRequired = runtimeConfig !== null && !configsEqual(config, runtimeConfig);
    const managedRestart = await canRestartCurrentGateway();
    const configState = resolveDashboardConfigState(
        runtimeConfig !== null,
        restartRequired,
        managedRestart,
    );
    const configStateKey = ({
        foreground: 'system.configForeground',
        applied: 'system.configApplied',
        pending: 'system.configPending',
        manual: 'system.configRestartManually',
    } as const)[configState];
    const configStateText = t(locale, configStateKey);
    const configPath = getConfigPath();
    const configExists = existsSync(configPath);

    const [runningRuns, templateStats, sidebar] = await Promise.all([
        TaskRunService.getAllRunningRuns(),
        TaskTemplateService.stats(),
        loadSidebarContext(''),
    ]);
    const runningTaskIds = [...new Set(runningRuns.map((run) => run.taskId))];
    const runningTaskRows = runningTaskIds.length > 0
        ? await db.select({ id: schema.tasks.id, name: schema.tasks.name }).from(schema.tasks).where(inArray(schema.tasks.id, runningTaskIds))
        : [];
    const runningTaskNames = new Map(runningTaskRows.map((row) => [row.id, row.name]));

    const view = renderSystemView({
        locale,
        config,
        runtimeConfig,
        activeConfig,
        configStateText,
        managedRestart,
        configPath,
        configExists,
        health: sidebar.health,
        runningRuns,
        runningTaskNames,
        templateStats,
    });

    return c.html(renderLayout({
        locale,
        activeTab: 'system',
        topbar: view.topbar,
        body: view.body,
        sidebar,
    }));
});

export const dashboardApp = app;

export default {
    hostname: '127.0.0.1',
    port: 4680,
    idleTimeout: 60,
    fetch: app.fetch,
};
