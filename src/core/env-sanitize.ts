export const GATEWAY_SECRET_ENV_KEYS = [
    'SUPERTASK_API_TOKEN',
    'SUPERTASK_WEBHOOK_SECRET',
    'SUPERTASK_WEBHOOK_URL',
    'OPENCODE_PASSWORD',
    'OPENCODE_SERVER_PASSWORD',
] as const;

/**
 * 构造传递给受管子进程或探测子进程的环境变量，剥离网关级鉴权、回调与服务端密码，
 * 防止具备本地命令执行能力的子进程窃取控制平面凭据。
 */
export function sanitizedChildEnv(
    baseEnv: NodeJS.ProcessEnv = process.env,
    overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv };
    for (const key of GATEWAY_SECRET_ENV_KEYS) {
        delete env[key];
    }
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete env[key];
        else env[key] = value;
    }
    return env;
}
