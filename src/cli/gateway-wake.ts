import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

const DEFAULT_DASHBOARD_PORT = 4680;
const DEFAULT_WAKE_TIMEOUT_MS = 120;
const MAX_WAKE_TIMEOUT_MS = 150;

export interface GatewayWakeOptions {
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    dbPath?: string;
    fetchImpl?: (input: string | URL, init?: RequestInit) => Promise<Response>;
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
    const url = resolveWakeTargetUrl(options.env ?? process.env, options.dbPath);
    if (!url) return false;

    const timeoutMs = Math.min(
        MAX_WAKE_TIMEOUT_MS,
        Math.max(10, options.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS),
    );
    const fetchFn = options.fetchImpl ?? fetch;

    const env = options.env ?? process.env;
    const apiToken = env.SUPERTASK_API_TOKEN?.trim();
    const headers: Record<string, string> = {
        'content-type': 'application/json',
    };
    if (apiToken) {
        headers.authorization = `Bearer ${apiToken}`;
    }

    try {
        const response = await fetchFn(url, {
            method: 'POST',
            headers,
            body: JSON.stringify({ reason }),
            signal: AbortSignal.timeout(timeoutMs),
        });
        return response.ok || response.status === 204;
    } catch {
        return false;
    }
}
