import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import { join, resolve } from 'path';

const DEFAULT_DASHBOARD_PORT = 4680;
const DEFAULT_WAKE_TIMEOUT_MS = 120;
const MAX_WAKE_TIMEOUT_MS = 150;
const GATEWAY_LOCK_STALE_MS = 30_000;

export interface GatewayWakeOptions {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    dbPath?: string;
    fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

function canonicalizePath(filePath: string): string {
    if (filePath === ':memory:') return filePath;
    try {
        return realpathSync(filePath);
    } catch {
        return resolve(filePath);
    }
}

function readLocalReadyGatewayLock(dbPath: string): { pid: number; readyAt: number } | null {
    if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) return null;
    let database: Database | null = null;
    try {
        database = new Database(dbPath, { readonly: true });
        const row = database.query(
            'SELECT pid, heartbeat_at, ready_at FROM gateway_lock WHERE id = 1',
        ).get() as { pid: number; heartbeat_at: number; ready_at: number | null } | null;
        if (!row || row.ready_at == null) return null;
        const ageMs = Date.now() - row.heartbeat_at;
        if (ageMs < -5_000 || ageMs >= GATEWAY_LOCK_STALE_MS) return null;
        return { pid: row.pid, readyAt: row.ready_at };
    } catch {
        return null;
    } finally {
        database?.close();
    }
}

async function verifyGatewayBeforeSendingToken(
    baseUrl: string,
    dbPath: string,
    timeoutMs: number,
    fetchFn: (input: string | URL, init?: RequestInit) => Promise<Response>,
): Promise<boolean> {
    const localLock = readLocalReadyGatewayLock(dbPath);
    if (!localLock) return false;
    try {
        const response = await fetchFn(`${baseUrl}/health`, {
            headers: { accept: 'application/json' },
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.status !== 200 && response.status !== 503) return false;
        const data = await response.json() as {
            pid?: unknown;
            dbPath?: unknown;
            lock?: { pid?: unknown; readyAt?: unknown } | null;
        };
        if (typeof data.pid !== 'number' || data.pid !== localLock.pid) return false;
        if (typeof data.dbPath !== 'string' || !data.dbPath.trim()
            || canonicalizePath(data.dbPath) !== canonicalizePath(dbPath)) {
            return false;
        }
        if (!data.lock || typeof data.lock !== 'object') return false;
        return data.lock.pid === localLock.pid && data.lock.readyAt === localLock.readyAt;
    } catch {
        return false;
    }
}

export function resolveDashboardBaseUrl(
    env: NodeJS.ProcessEnv = process.env,
    dbPath?: string,
): string | null {
    if (env.SUPERTASK_DISABLE_WAKE === '1') return null;

    const customDb = Boolean(env.SUPERTASK_DB_PATH?.trim()) || dbPath === ':memory:';
    const customConfig = Boolean(env.SUPERTASK_CONFIG_PATH?.trim());
    // 隔离数据库未配对专属配置文件时，不向默认端口发起请求，避免误唤醒无关实例或拖慢测试。
    if (customDb && !customConfig) return null;

    const configPath = env.SUPERTASK_CONFIG_PATH?.trim()
        || join(homedir(), '.config/opencode/supertask.json');

    let enabled = true;
    let port = DEFAULT_DASHBOARD_PORT;

    if (existsSync(configPath)) {
        try {
            const raw = JSON.parse(readFileSync(configPath, 'utf8')) as {
                dashboard?: { enabled?: unknown; port?: unknown };
            };
            if (raw.dashboard && typeof raw.dashboard === 'object') {
                if (raw.dashboard.enabled === false) enabled = false;
                if (typeof raw.dashboard.port === 'number'
                    && Number.isInteger(raw.dashboard.port)
                    && raw.dashboard.port >= 1
                    && raw.dashboard.port <= 65535) {
                    port = raw.dashboard.port;
                }
            }
        } catch {
            return null;
        }
    }

    if (!enabled) return null;
    return `http://127.0.0.1:${port}`;
}

export function resolveWakeTargetUrl(
    env: NodeJS.ProcessEnv = process.env,
    dbPath?: string,
): string | null {
    const base = resolveDashboardBaseUrl(env, dbPath);
    return base ? `${base}/api/internal/wake` : null;
}

/**
 * 写入队列或模板后向本机 Gateway 发起 best-effort 唤醒。
 * 超时严格不超过 150ms，任何网络或状态异常均静默忽略，绝不阻塞主流程。
 */
export async function wakeGateway(
    reason = 'external-write',
    options: GatewayWakeOptions = {},
): Promise<boolean> {
    const env = options.env ?? process.env;
    const baseUrl = resolveDashboardBaseUrl(env, options.dbPath);
    if (!baseUrl) return false;
    const url = `${baseUrl}/api/internal/wake`;

    const timeoutMs = Math.min(
        MAX_WAKE_TIMEOUT_MS,
        Math.max(10, options.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS),
    );
    const fetchFn = options.fetchImpl ?? fetch;

    const apiToken = env.SUPERTASK_API_TOKEN?.trim();
    const headers: Record<string, string> = {
        'content-type': 'application/json',
    };
    if (apiToken) {
        const dbPath = options.dbPath
            ?? env.SUPERTASK_DB_PATH?.trim()
            ?? join(homedir(), '.local/share/opencode/tasks.db');
        const verified = await verifyGatewayBeforeSendingToken(baseUrl, dbPath, timeoutMs, fetchFn);
        if (!verified) return false;
        headers.authorization = `Bearer ${apiToken}`;
    }

    try {
        const response = await fetchFn(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ reason }),
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
        });
        return response.ok || response.status === 204;
    } catch {
        return false;
    }
}
