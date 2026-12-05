import { accessSync, constants, statSync } from "fs";
import { resolve } from "path";
import { getPackageVersion } from "../core/package-version";
import {
    PROCESS_NAME,
    currentGatewayRuntime,
    databasePath,
    ensurePm2LogRotation,
    gatewayRuntimeFromProcess,
    gatewayVersionFromLock,
    getRunningVersion,
    installPm2,
    isGatewayReady,
    isPm2Installed,
    packageVersionFromGatewayEntry,
    pm2Exec,
    pm2JsonList,
    refreshGatewayExecutionEnvironment,
    requirePm2,
    resolveGatewayEntry,
    savePm2State,
    waitForGatewayReady,
    writeRunningVersion,
    type EnsureGatewayResult,
    type GatewayDiagnostic,
    type GatewayMaintenanceResult,
    type GatewayMaintenanceState,
    type GatewayMaintenanceWorkGuard,
    type GatewayRuntime,
    type Pm2Process,
} from "./pm2-cli";
import {
    assertOpenCodeRuntime,
    assertPm2KillTimeoutCoversShutdown,
    assertRuntimeCanControlPm2,
    currentScope,
    diagnoseOpenCodeRuntime,
    gatewayKillTimeoutMs,
    gatewayTerminationCommandTimeoutMs,
    pm2MaxMemoryRestart,
    requirePm2Termination,
    runtimeScope,
    scopesMatch,
    withManagementLock,
} from "./pm2-scope";
import {
    installMacLaunchAgent,
    isLinuxStartupConfigured,
    isMacLaunchAgentConfigured,
    removeMacLaunchAgent,
} from "./pm2-startup";

export function getGatewayDiagnostic(options: { probeOpenCode?: boolean } = {}): GatewayDiagnostic {
    const producerScope = currentScope();
    if (!isPm2Installed()) {
        return {
            pm2Installed: false,
            processFound: false,
            status: null,
            pid: null,
            ready: false,
            runningVersion: getRunningVersion(),
            gatewayEntry: null,
            gatewayPackageVersion: null,
            logRotationInstalled: false,
            startupConfigured: process.platform === "darwin" || process.platform === "linux" ? false : null,
            currentScope: producerScope,
            gatewayScope: null,
            scopeMatches: false,
            gatewayOpenCode: null,
        };
    }

    const processes = pm2JsonList();
    const gateway = processes.find((item) => item.name === PROCESS_NAME);
    const runtime = gatewayRuntimeFromProcess(gateway);
    const gatewayEnv = runtime?.env ?? process.env;
    const managedScope = runtime ? runtimeScope(runtime) : null;
    const pid = typeof gateway?.pid === "number" ? gateway.pid : null;
    const readyPath = managedScope?.databasePath ?? databasePath();
    const lockedVersion = pid == null ? undefined : gatewayVersionFromLock(pid, readyPath);
    const gatewayEntry = runtime?.gatewayEntry ?? null;
    return {
        pm2Installed: true,
        processFound: gateway != null,
        status: gateway?.pm2_env?.status ?? null,
        pid,
        ready: pid != null && isGatewayReady(pid, readyPath),
        runningVersion: lockedVersion === undefined
            ? getRunningVersion(gatewayEnv, runtime?.cwd)
            : lockedVersion,
        gatewayEntry,
        gatewayPackageVersion: packageVersionFromGatewayEntry(gatewayEntry),
        logRotationInstalled: processes.some((item) => (
            item.name === "pm2-logrotate" && item.pm2_env?.status === "online"
        )),
        startupConfigured: process.platform === "darwin"
            ? isMacLaunchAgentConfigured(
                managedScope?.pm2Home ?? producerScope.pm2Home,
                runtime ?? undefined,
            )
            : process.platform === "linux"
                ? isLinuxStartupConfigured(gatewayEnv, runtime?.cwd, runtime ?? undefined)
                : null,
        currentScope: producerScope,
        gatewayScope: managedScope,
        scopeMatches: managedScope != null && scopesMatch(producerScope, managedScope),
        gatewayOpenCode: runtime === null || !options.probeOpenCode
            ? null
            : diagnoseOpenCodeRuntime(runtime),
    };
}

export function isGatewayRunning(): boolean {
    if (!isPm2Installed()) return false;
    const proc = pm2JsonList().find((item) => item.name === PROCESS_NAME);
    const runtime = gatewayRuntimeFromProcess(proc);
    return proc?.pm2_env?.status === "online"
        && typeof proc.pid === "number"
        && runtime !== null
        && isGatewayReady(proc.pid, runtimeScope(runtime).databasePath);
}

function pm2StartGateway(runtime = currentGatewayRuntime(), expectedVersion?: string): void {
    try {
        accessSync(runtime.bunPath, constants.X_OK);
        accessSync(runtime.gatewayEntry, constants.R_OK);
        if (!statSync(runtime.cwd).isDirectory()) throw new Error("cwd is not a directory");
    } catch (error) {
        throw new Error(`[supertask] Gateway 目标运行时不可用: ${error instanceof Error ? error.message : String(error)}`);
    }
    const killTimeoutMs = gatewayKillTimeoutMs(runtime);
    requirePm2([
        "start",
        runtime.bunPath,
        "--name",
        PROCESS_NAME,
        "--interpreter",
        "none",
        "--restart-delay",
        "5000",
        "--max-restarts",
        "30",
        "--max-memory-restart",
        pm2MaxMemoryRestart(runtime.env),
        "--kill-timeout",
        String(killTimeoutMs),
        "--cwd",
        runtime.cwd,
        "--",
        runtime.gatewayEntry,
    ], "pm2 start", { env: runtime.env });
    const started = pm2JsonList(runtime.env).find((item) => item.name === PROCESS_NAME);
    if (started?.pm2_env?.status !== "online") {
        throw new Error(`[supertask] Gateway did not become online (status: ${started?.pm2_env?.status ?? "missing"})`);
    }
    const observedRuntime = gatewayRuntimeFromProcess(started);
    if (
        !observedRuntime
        || observedRuntime.gatewayEntry !== resolve(runtime.gatewayEntry)
        || observedRuntime.bunPath !== runtime.bunPath
        || observedRuntime.cwd !== resolve(runtime.cwd)
        || !scopesMatch(runtimeScope(observedRuntime), runtimeScope(runtime))
    ) {
        throw new Error("[supertask] PM2 online 记录与本次启动目标不一致，已拒绝接管");
    }
    if (
        typeof started.pid !== "number"
        || !waitForGatewayReady(started.pid, runtimeScope(runtime).databasePath, runtime.env)
    ) {
        throw new Error("[supertask] Gateway 进程 online，但未在限定时间内就绪；请查看 pm2 logs supertask-gateway");
    }
    // 就绪锁记录的版本必须是本次目标版本（入口指向陈旧缓存或被覆盖时会不一致）；旧版 Gateway 不写版本则无法比较。
    const readyVersion = gatewayVersionFromLock(started.pid, runtimeScope(runtime).databasePath);
    if (expectedVersion !== undefined && typeof readyVersion === "string" && readyVersion !== expectedVersion) {
        throw new Error(`[supertask] Gateway 已就绪，但运行版本 ${readyVersion} 不是目标版本 ${expectedVersion}`);
    }
}

/**
 * 新 Gateway 启动失败后的统一回滚：清理失败进程的错误不能覆盖原始错误，也不能阻止尝试恢复旧 Gateway。
 */
function rollbackFailedGatewayStart(
    error: unknown,
    targetRuntime: GatewayRuntime,
    oldRuntime: GatewayRuntime | null,
    before: string | null,
): never {
    const message = (value: unknown) => (value instanceof Error ? value.message : String(value));
    const problems: string[] = [];
    try {
        const failed = pm2JsonList(targetRuntime.env).find((item) => item.name === PROCESS_NAME);
        if (failed) {
            requirePm2Termination(
                "delete",
                "pm2 delete failed Gateway",
                gatewayRuntimeFromProcess(failed) ?? targetRuntime,
            );
        }
    } catch (cleanupError) {
        problems.push(`清理失败的新 Gateway 失败: ${message(cleanupError)}`);
    }
    if (!oldRuntime) {
        if (problems.length === 0) throw error;
        throw new Error(`${message(error)}; ${problems.join("; ")}`);
    }
    try {
        pm2StartGateway(oldRuntime);
        savePm2State(oldRuntime.env);
        if (before) writeRunningVersion(before, oldRuntime.env, oldRuntime.cwd);
    } catch (rollbackError) {
        problems.push(`旧 Gateway 回滚也失败: ${message(rollbackError)}`);
        throw new Error(`${message(error)}; ${problems.join("; ")}`);
    }
    throw new Error(`${message(error)}; ${[...problems, "已回滚到旧 Gateway"].join("; ")}`);
}

/**
 * install / upgrade / ensureGateway 共用的受保护替换与回滚骨架：
 * 预检超时与 OpenCode → 删除旧进程 → 启动并等待新进程就绪 → 持久化 dump 与版本；失败自动回滚完整旧环境。
 */
function replaceGatewayProcess(params: {
    existing: Pm2Process | undefined;
    oldRuntime: GatewayRuntime | null;
    targetRuntime: GatewayRuntime;
    version: string;
    before: string | null;
    deleteAction: string;
    controlAlreadyVerified?: boolean;
}): void {
    const { existing, oldRuntime, targetRuntime, version, before, deleteAction } = params;
    if (!params.controlAlreadyVerified) assertRuntimeCanControlPm2(oldRuntime, existing);
    gatewayKillTimeoutMs(targetRuntime);
    gatewayTerminationCommandTimeoutMs(targetRuntime);
    assertOpenCodeRuntime(targetRuntime);
    if (existing) requirePm2Termination("delete", deleteAction, oldRuntime!);

    try {
        pm2StartGateway(targetRuntime, version);
        savePm2State(targetRuntime.env);
        writeRunningVersion(version, targetRuntime.env, targetRuntime.cwd);
    } catch (error) {
        rollbackFailedGatewayStart(error, targetRuntime, oldRuntime, before);
    }
}

export function stopGatewayForMaintenance(): GatewayMaintenanceState {
    if (!isPm2Installed()) return { wasRunning: false };

    const proc = pm2JsonList().find((item) => item.name === PROCESS_NAME);
    const runtime = gatewayRuntimeFromProcess(proc);
    const managedCurrentDatabase = proc?.pm2_env?.status === "online"
        && typeof proc.pid === "number"
        && runtime !== null
        && scopesMatch(currentScope(), runtimeScope(runtime))
        && isGatewayReady(proc.pid, runtimeScope(runtime).databasePath);
    if (!managedCurrentDatabase) return { wasRunning: false };

    assertRuntimeCanControlPm2(runtime, proc);
    assertPm2KillTimeoutCoversShutdown(runtime);
    const state: GatewayMaintenanceState = { wasRunning: true, env: runtime.env, cwd: runtime.cwd };
    try {
        requirePm2Termination("stop", "pm2 stop Gateway for database maintenance", runtime);
    } catch (error) {
        // PM2 可能已开始停止 Gateway 后 CLI 才超时或失败；维护尚未开始，按“失败也恢复原状态”尝试恢复。
        try {
            restartGatewayAfterMaintenance(state);
        } catch (restartError) {
            const original = error instanceof Error ? error.message : String(error);
            const restart = restartError instanceof Error ? restartError.message : String(restartError);
            throw new Error(`${original}；Gateway 自动恢复也失败：${restart}`);
        }
        throw error;
    }
    return state;
}

export function restartGatewayAfterMaintenance(state: GatewayMaintenanceState): boolean {
    if (!state.wasRunning) return false;

    const env = state.env ?? process.env;
    const cwd = state.cwd ?? process.cwd();
    requirePm2(["start", PROCESS_NAME], "pm2 restart Gateway after database maintenance", { env });
    const started = pm2JsonList(env).find((item) => item.name === PROCESS_NAME);
    if (started?.pm2_env?.status !== "online") {
        throw new Error(
            `[supertask] Gateway 数据库维护后未恢复 online（状态：${started?.pm2_env?.status ?? "missing"}）`,
        );
    }
    if (typeof started.pid !== "number" || !waitForGatewayReady(started.pid, databasePath(env, cwd), env)) {
        throw new Error("[supertask] Gateway 数据库维护后已 online，但未在限定时间内就绪；请查看 pm2 logs supertask-gateway");
    }
    return true;
}

export function withGatewayMaintenance<T>(
    keepStopped: boolean,
    operation: () => T,
    guard?: GatewayMaintenanceWorkGuard,
): GatewayMaintenanceResult<T> {
    return withManagementLock(() => {
        const baseline = guard?.assertIdleBeforeStop();
        const state = stopGatewayForMaintenance();
        if (guard && baseline !== undefined) {
            try {
                guard.assertNoRunsStartedSince(baseline);
            } catch (error) {
                // 维护未开始，无论 keepStopped 都恢复原状态；恢复失败不得吞掉原始错误。
                if (state.wasRunning) {
                    try {
                        restartGatewayAfterMaintenance(state);
                    } catch (restartError) {
                        const original = error instanceof Error ? error.message : String(error);
                        const restart = restartError instanceof Error ? restartError.message : String(restartError);
                        throw new Error(`${original}；Gateway 自动恢复也失败：${restart}`);
                    }
                }
                throw error;
            }
        }
        let result: T;
        try {
            result = operation();
        } catch (error) {
            if (state.wasRunning && !keepStopped) {
                try {
                    restartGatewayAfterMaintenance(state);
                } catch (restartError) {
                    const original = error instanceof Error ? error.message : String(error);
                    const restart = restartError instanceof Error ? restartError.message : String(restartError);
                    throw new Error(`${original}；Gateway 自动恢复也失败：${restart}`);
                }
            }
            throw error;
        }

        let restarted = false;
        if (state.wasRunning && !keepStopped) {
            try {
                restarted = restartGatewayAfterMaintenance(state);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                throw new Error(`数据库维护已完成，但 Gateway 自动重启失败：${message}`);
            }
        }
        return {
            result,
            wasRunning: state.wasRunning,
            restarted,
            keptStopped: state.wasRunning && keepStopped,
        };
    });
}

export function install(): void {
    return withManagementLock(installUnlocked);
}

function installUnlocked(): void {
    if (!isPm2Installed() && !installPm2()) {
        throw new Error("[supertask] Failed to install pm2. Please install it manually: npm install -g pm2");
    }

    const existing = pm2JsonList().find((item) => item.name === PROCESS_NAME);
    const oldRuntime = gatewayRuntimeFromProcess(existing);
    const targetRuntime = oldRuntime
        ? refreshGatewayExecutionEnvironment(oldRuntime, resolveGatewayEntry())
        : currentGatewayRuntime();
    const before = getRunningVersion(oldRuntime?.env ?? process.env, oldRuntime?.cwd);
    if (oldRuntime && !scopesMatch(currentScope(), runtimeScope(oldRuntime))) {
        throw new Error("[supertask] 当前 CLI 与 PM2 Gateway 的数据库/配置/OpenCode 运行作用域不一致，已拒绝覆盖");
    }

    replaceGatewayProcess({
        existing,
        oldRuntime,
        targetRuntime,
        version: getPackageVersion(),
        before,
        deleteAction: "pm2 delete existing Gateway",
    });

    if (!ensurePm2LogRotation(targetRuntime.env)) {
        console.warn("[supertask] pm2-logrotate 安装或配置失败；Gateway 已运行，但请执行 `supertask doctor` 检查日志治理。");
    }
    if (process.platform === "darwin") {
        const path = installMacLaunchAgent(targetRuntime);
        console.log(`[supertask] macOS LaunchAgent installed: ${path}`);
    } else {
        const startup = pm2Exec(["startup"], { env: targetRuntime.env });
        if (startup.output) console.log(startup.output);
        if (process.platform === "linux" && (!startup.ok || !isLinuxStartupConfigured(targetRuntime.env, targetRuntime.cwd, targetRuntime))) {
            throw new Error("[supertask] pm2 startup 未完成或 systemd 自启未生效；Gateway 当前已运行，但安装未达到可重启恢复标准");
        }
    }

    console.log("[supertask] Gateway installed and running.");
    console.log("[supertask] Manage with: pm2 status / pm2 logs supertask-gateway");
}

export function uninstall(): void {
    return withManagementLock(uninstallUnlocked);
}

function uninstallUnlocked(): void {
    if (!isPm2Installed()) throw new Error("[supertask] pm2 is not installed");
    const existing = pm2JsonList().find((item) => item.name === PROCESS_NAME);
    const runtime = gatewayRuntimeFromProcess(existing);
    assertRuntimeCanControlPm2(runtime, existing);
    if (existing) requirePm2Termination("delete", "pm2 delete Gateway", runtime!);
    savePm2State(runtime?.env);
    if (process.platform === "darwin") removeMacLaunchAgent();
    console.log("[supertask] Gateway removed from pm2. Other pm2 startup entries were preserved.");
}

export function upgrade(target?: {
    gatewayEntry: string;
    version: string;
}): { before: string | null; after: string; restarted: boolean } {
    return withManagementLock(() => upgradeUnlocked(target));
}

function upgradeUnlocked(target?: {
    gatewayEntry: string;
    version: string;
}): { before: string | null; after: string; restarted: boolean } {
    if (!isPm2Installed()) {
        throw new Error("[supertask] pm2 is not installed. Run `supertask install` first.");
    }

    const existing = pm2JsonList().find((item) => item.name === PROCESS_NAME);
    const oldRuntime = existing
        ? (gatewayRuntimeFromProcess(existing)
            ?? (process.env.SUPERTASK_GATEWAY_ENTRY ? currentGatewayRuntime(resolveGatewayEntry()) : null))
        : null;
    const before = getRunningVersion(oldRuntime?.env ?? process.env, oldRuntime?.cwd);
    const currentVersion = target?.version ?? getPackageVersion();
    const targetRuntime = oldRuntime
        ? refreshGatewayExecutionEnvironment(
            oldRuntime,
            target?.gatewayEntry ?? oldRuntime.gatewayEntry,
        )
        : currentGatewayRuntime(target?.gatewayEntry ?? resolveGatewayEntry());

    replaceGatewayProcess({
        existing,
        oldRuntime,
        targetRuntime,
        version: currentVersion,
        before,
        deleteAction: "pm2 delete old Gateway",
    });

    return { before, after: currentVersion, restarted: true };
}

export function ensureGateway(): EnsureGatewayResult {
    return withManagementLock(ensureGatewayUnlocked);
}

function ensureGatewayUnlocked(): EnsureGatewayResult {
    if (!isPm2Installed()) {
        return { ok: false, reason: "pm2-not-installed" };
    }

    const currentVersion = getPackageVersion();
    const processList = pm2JsonList();
    const existing = processList.find((item) => item.name === PROCESS_NAME);
    const oldRuntime = gatewayRuntimeFromProcess(existing);
    if (oldRuntime && !scopesMatch(currentScope(), runtimeScope(oldRuntime))) {
        throw new Error("[supertask] 当前 OpenCode/CLI 与 PM2 Gateway 的数据库、配置或 OpenCode 可执行文件作用域不一致，已拒绝继续写入");
    }
    assertRuntimeCanControlPm2(oldRuntime, existing);
    const lockedVersion = existing && typeof existing.pid === "number" && oldRuntime
        ? gatewayVersionFromLock(existing.pid, runtimeScope(oldRuntime).databasePath)
        : undefined;
    if (
        existing?.pm2_env?.status === "online"
        && typeof existing.pid === "number"
        && oldRuntime !== null
        && isGatewayReady(existing.pid, runtimeScope(oldRuntime).databasePath)
        && (
            lockedVersion === currentVersion
            || (
                lockedVersion === undefined
                && getRunningVersion(oldRuntime.env, oldRuntime.cwd) === currentVersion
            )
        )
    ) {
        return { ok: true, action: "already-running" };
    }

    const targetRuntime = oldRuntime
        ? { ...oldRuntime, gatewayEntry: resolve(resolveGatewayEntry()) }
        : currentGatewayRuntime();
    const before = getRunningVersion(oldRuntime?.env ?? process.env, oldRuntime?.cwd);

    replaceGatewayProcess({
        existing,
        oldRuntime,
        targetRuntime,
        version: currentVersion,
        before,
        deleteAction: "pm2 delete stale Gateway",
        controlAlreadyVerified: true,
    });

    return { ok: true, action: existing ? "restarted" : "started" };
}
