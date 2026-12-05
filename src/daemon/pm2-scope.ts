import { spawnSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { Database } from "bun:sqlite";
import { loadConfig } from "../gateway/config";
import { ManagementLockBusyError, withExclusiveManagementLock } from "./management-lock";
import {
    PROCESS_NAME,
    gatewayRuntimeFromProcess,
    isPm2Installed,
    launchAgentPath,
    plistValue,
    pm2CommandTimeoutMs,
    pm2Exec,
    pm2JsonList,
    requirePm2,
    resolveRuntimeExecutable,
    runtimeHome,
    runtimePath,
    type GatewayRuntime,
    type OpenCodeRuntimeDiagnostic,
    type Pm2Process,
    type RuntimeScope,
} from "./pm2-cli";

export function canonicalManagementLockPath(
    env: NodeJS.ProcessEnv = process.env,
    cwd = process.cwd(),
): string {
    const home = runtimeHome(env);
    const pm2Home = env.PM2_HOME
        ? runtimePath(env.PM2_HOME, cwd)
        : join(home, ".pm2");
    return join(pm2Home, "supertask-gateway.manage.sqlite");
}

export function managementLockPath(
    env: NodeJS.ProcessEnv = process.env,
    cwd = process.cwd(),
): string {
    const override = env.SUPERTASK_PM2_MANAGEMENT_LOCK;
    if (override) return runtimePath(override, cwd);
    return join(runtimeScope({ env, cwd }).pm2Home, "supertask-gateway.manage.sqlite");
}

export function runtimeScope(runtime: Pick<GatewayRuntime, "cwd" | "env">): RuntimeScope {
    const { cwd, env } = runtime;
    const home = runtimeHome(env);
    return {
        cwd: resolve(cwd),
        databasePath: env.SUPERTASK_DB_PATH
            ? runtimePath(env.SUPERTASK_DB_PATH, cwd)
            : join(home, ".local/share/opencode/tasks.db"),
        configPath: env.SUPERTASK_CONFIG_PATH
            ? runtimePath(env.SUPERTASK_CONFIG_PATH, cwd)
            : join(home, ".config/opencode/supertask.json"),
        opencodePath: resolveRuntimeExecutable(env.SUPERTASK_OPENCODE_BIN ?? "opencode", env, cwd),
        home,
        pm2Home: env.PM2_HOME
            ? runtimePath(env.PM2_HOME, cwd)
            : join(home, ".pm2"),
        managementLockPath: canonicalManagementLockPath(env, cwd),
    };
}

export function scopesMatch(left: RuntimeScope, right: RuntimeScope): boolean {
    return left.databasePath === right.databasePath
        && left.configPath === right.configPath
        && left.opencodePath === right.opencodePath
        && left.home === right.home
        && left.pm2Home === right.pm2Home
        && left.managementLockPath === right.managementLockPath;
}

export function currentScope(): RuntimeScope {
    return runtimeScope({ cwd: process.cwd(), env: process.env });
}

export function diagnoseOpenCodeRuntime(
    runtime: Pick<GatewayRuntime, "cwd" | "env"> = {
        cwd: process.cwd(),
        env: process.env,
    },
): OpenCodeRuntimeDiagnostic {
    const executable = runtimeScope(runtime).opencodePath;
    const result = spawnSync(executable, ["--version"], {
        cwd: runtime.cwd,
        env: runtime.env,
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
    });
    const ok = result.status === 0 && result.error === undefined;
    return {
        ok,
        executable,
        version: ok ? result.stdout.trim() || result.stderr.trim() || null : null,
        error: ok
            ? null
            : result.error?.message
                || result.stderr.trim()
                || result.stdout.trim()
                || `exit code ${result.status}`,
    };
}

export function assertOpenCodeRuntime(runtime: GatewayRuntime): void {
    const diagnostic = diagnoseOpenCodeRuntime(runtime);
    if (!diagnostic.ok) {
        throw new Error(
            `[supertask] 目标 Gateway 环境无法执行 OpenCode (${diagnostic.executable}): ${diagnostic.error}`,
        );
    }
}

export function pm2MaxMemoryRestart(env: NodeJS.ProcessEnv = process.env): string {
    const value = env.SUPERTASK_PM2_MAX_MEMORY ?? "512M";
    if (!/^\d+(?:K|M|G)$/i.test(value)) {
        throw new Error("[supertask] SUPERTASK_PM2_MAX_MEMORY 必须使用 512M / 1G 这类格式");
    }
    return value;
}

export function gatewayKillTimeoutMs(runtime: GatewayRuntime): number {
    const shutdownGracePeriodMs = loadConfig(runtimeScope(runtime).configPath).worker.shutdownGracePeriodMs;
    const minimumKillTimeoutMs = shutdownGracePeriodMs + 15_000;
    const configuredValue = runtime.env.SUPERTASK_PM2_KILL_TIMEOUT_MS;
    if (configuredValue !== undefined) {
        const configuredKillTimeout = Number(configuredValue);
        if (!Number.isInteger(configuredKillTimeout) || configuredKillTimeout < minimumKillTimeoutMs) {
            throw new Error(
                `[supertask] SUPERTASK_PM2_KILL_TIMEOUT_MS 必须是至少 ${minimumKillTimeoutMs} 的整数`
                + `（worker shutdown grace ${shutdownGracePeriodMs}ms + 15000ms 收尾余量）`,
            );
        }
        return configuredKillTimeout;
    }
    return Math.max(runtime.killTimeoutMs ?? 0, minimumKillTimeoutMs);
}

export function gatewayTerminationCommandTimeoutMs(runtime: GatewayRuntime): number {
    const effectiveKillTimeoutMs = Math.max(
        runtime.killTimeoutMs ?? 0,
        gatewayKillTimeoutMs(runtime),
    );
    const minimumCommandTimeoutMs = effectiveKillTimeoutMs + 5_000;
    const configuredValue = runtime.env.SUPERTASK_PM2_COMMAND_TIMEOUT_MS;
    if (configuredValue !== undefined) {
        const configuredTimeoutMs = Number(configuredValue);
        if (!Number.isInteger(configuredTimeoutMs) || configuredTimeoutMs < minimumCommandTimeoutMs) {
            throw new Error(
                `[supertask] SUPERTASK_PM2_COMMAND_TIMEOUT_MS 必须是至少 ${minimumCommandTimeoutMs} 的整数`
                + `（Gateway kill timeout ${effectiveKillTimeoutMs}ms + 5000ms PM2 收尾余量）`,
            );
        }
        return configuredTimeoutMs;
    }
    return Math.max(pm2CommandTimeoutMs(runtime.env), minimumCommandTimeoutMs);
}

function runningWorkCount(path: string): number {
    if (!existsSync(path)) return 0;
    let database: Database | null = null;
    try {
        database = new Database(path, { readonly: true });
        const tables = database.query(
            "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN ('tasks', 'task_runs')",
        ).get() as { count: number } | null;
        if (Number(tables?.count ?? 0) < 2) return 0;
        const row = database.query(
            "SELECT (SELECT COUNT(*) FROM tasks WHERE status = 'running') + (SELECT COUNT(*) FROM task_runs WHERE status = 'running') AS count",
        ).get() as { count: number } | null;
        return Number(row?.count ?? 0);
    } finally {
        database?.close();
    }
}

/**
 * PM2 用进程自身保存的 kill_timeout 执行 stop/delete，命令侧超时无法延长它。若该值短于
 * shutdown grace + 15s 且仍有运行中任务，PM2 会在优雅停机中途 SIGKILL，run 只能进入隔离；
 * 此时在终止前失败关闭。没有运行中任务时停机很快，允许继续以免旧安装永远无法升级。
 */
export function assertPm2KillTimeoutCoversShutdown(runtime: GatewayRuntime): void {
    if (runtime.pm2KillTimeoutMs === undefined) return;
    const scope = runtimeScope(runtime);
    const requiredMs = loadConfig(scope.configPath).worker.shutdownGracePeriodMs + 15_000;
    if (runtime.pm2KillTimeoutMs >= requiredMs) return;
    const running = runningWorkCount(scope.databasePath);
    if (running === 0) return;
    throw new Error(
        `[supertask] PM2 Gateway 的 kill_timeout 为 ${runtime.pm2KillTimeoutMs}ms，低于 shutdown grace + 15000ms（${requiredMs}ms），`
        + `且仍有 ${running} 个运行中任务/执行记录；现在停止会在优雅停机中途被强制终止。请等待任务完成后重试`,
    );
}

export function requirePm2Termination(
    command: "stop" | "delete",
    action: string,
    runtime: GatewayRuntime,
): string {
    assertPm2KillTimeoutCoversShutdown(runtime);
    return requirePm2([command, PROCESS_NAME], action, {
        env: runtime.env,
        timeoutMs: gatewayTerminationCommandTimeoutMs(runtime),
    });
}

export function assertRuntimeCanControlPm2(runtime: GatewayRuntime | null, existing?: Pm2Process): void {
    if (!existing) return;
    if (!runtime) {
        throw new Error(
            "[supertask] 无法完整验证已有 Gateway 的入口、Bun 和 cwd，已拒绝删除现有进程",
        );
    }
    const probe = pm2Exec(["--version"], { env: runtime.env });
    if (!probe.ok) {
        throw new Error(
            `[supertask] 保存的 Gateway 运行环境无法执行 pm2，已拒绝删除现有进程；请先修复 PATH 或 SUPERTASK_PM2_BIN: ${probe.output || "pm2 unavailable"}`,
        );
    }
    const observed = pm2JsonList(runtime.env).find((item) => item.name === PROCESS_NAME);
    const observedRuntime = gatewayRuntimeFromProcess(observed);
    if (
        !observed
        || observed.pid !== existing.pid
        || !observedRuntime
        || observedRuntime.gatewayEntry !== runtime.gatewayEntry
        || observedRuntime.bunPath !== runtime.bunPath
        || observedRuntime.cwd !== runtime.cwd
    ) {
        throw new Error("[supertask] 保存的 PM2 环境无法重现同一 Gateway 记录，已拒绝删除现有进程");
    }
}

function addLegacyManagementLock(
    paths: Set<string>,
    env: Record<string, unknown> | undefined,
    cwd: string,
): void {
    const value = env?.SUPERTASK_PM2_MANAGEMENT_LOCK;
    if (typeof value === "string" && value.length > 0) paths.add(runtimePath(value, cwd));
}

function collectLegacyLockFromProcess(paths: Set<string>, gateway: Pm2Process | undefined): void {
    const cwd = gateway?.pm2_env?.pm_cwd ?? gateway?.pm_cwd;
    if (typeof cwd === "string") {
        addLegacyManagementLock(paths, gateway?.pm2_env?.env ?? gateway?.env, cwd);
    }
}

function savedManagementLockPaths(): string[] {
    const canonical = canonicalManagementLockPath();
    const legacy = new Set<string>();
    addLegacyManagementLock(legacy, process.env, process.cwd());

    const pm2Home = currentScope().pm2Home;
    try {
        const dump = JSON.parse(readFileSync(join(pm2Home, "dump.pm2"), "utf8")) as unknown;
        if (Array.isArray(dump)) {
            collectLegacyLockFromProcess(
                legacy,
                (dump as Pm2Process[]).find((item) => item.name === PROCESS_NAME),
            );
        }
    } catch {}

    if (process.platform === "darwin") {
        try {
            const configured = plistValue(
                readFileSync(launchAgentPath(), "utf8"),
                "SUPERTASK_PM2_MANAGEMENT_LOCK",
            );
            if (configured) legacy.add(resolve(configured));
        } catch {}
    }

    if (isPm2Installed()) {
        collectLegacyLockFromProcess(
            legacy,
            pm2JsonList().find((item) => item.name === PROCESS_NAME),
        );
    }

    return [
        canonical,
        ...[...legacy].filter((path) => path !== canonical).sort(),
    ];
}

function withManagementLocks<T>(
    paths: string[],
    timeoutMs: number,
    action: () => T,
    index = 0,
): T {
    const path = paths[index];
    if (!path) return action();
    return withExclusiveManagementLock(
        path,
        timeoutMs,
        () => withManagementLocks(paths, timeoutMs, action, index + 1),
    );
}

function assertMacLaunchAgentPm2HomeMatchesCurrent(): void {
    if (process.platform !== "darwin") return;
    try {
        const configuredPm2Home = plistValue(
            readFileSync(launchAgentPath(), "utf8"),
            "PM2_HOME",
        );
        if (!configuredPm2Home) return;
        const installedPm2Home = resolve(configuredPm2Home);
        const activePm2Home = currentScope().pm2Home;
        if (installedPm2Home !== activePm2Home) {
            throw new Error(
                `[supertask] 已安装的 macOS LaunchAgent 使用 PM2_HOME=${installedPm2Home}，`
                + `当前 CLI 使用 ${activePm2Home}；为避免两个 PM2 daemon 同时管理 Gateway，已拒绝修改。`
                + `请使用 PM2_HOME=${installedPm2Home} 重新执行命令`,
            );
        }
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("[supertask] 已安装的 macOS LaunchAgent")) {
            throw error;
        }
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

export function withManagementLock<T>(action: () => T): T {
    const paths = savedManagementLockPaths();
    const configuredTimeout = Number(process.env.SUPERTASK_PM2_MANAGEMENT_LOCK_TIMEOUT_MS ?? 15_000);
    const timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0
        ? configuredTimeout
        : 15_000;
    try {
        return withManagementLocks(paths, timeoutMs, () => {
            assertMacLaunchAgentPm2HomeMatchesCurrent();
            return action();
        });
    } catch (error) {
        if (error instanceof ManagementLockBusyError) {
            throw new Error("[supertask] 另一个 Gateway 管理操作仍在进行，已拒绝并发修改 PM2 状态");
        }
        throw error;
    }
}
