import { execSync, spawnSync } from "child_process";
import {
    accessSync,
    constants,
    existsSync,
    mkdirSync,
    readFileSync,
    statSync,
    writeFileSync,
} from "fs";
import { homedir } from "os";
import { delimiter, dirname, isAbsolute, join, resolve } from "path";
import { fileURLToPath } from "url";
import { Database } from "bun:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const PROCESS_NAME = "supertask-gateway";
export const MAC_LAUNCH_AGENT_LABEL = "com.supertask.pm2-resurrect";
// PM2 未显式配置 kill_timeout 时的默认值。
export const PM2_DEFAULT_KILL_TIMEOUT_MS = 1_600;
export const GATEWAY_LOCK_STALE_MS = 30_000;

export interface Pm2Process {
    name: string;
    pid?: number;
    args?: string[] | string;
    pm_exec_path?: string;
    pm_cwd?: string;
    env?: Record<string, unknown>;
    kill_timeout?: number;
    pm2_env?: {
        status?: string;
        args?: string[] | string;
        pm_exec_path?: string;
        pm_cwd?: string;
        env?: Record<string, unknown>;
        kill_timeout?: number;
    };
}

export interface GatewayRuntime {
    gatewayEntry: string;
    bunPath: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    killTimeoutMs?: number;
    /** 已存在 PM2 进程实际生效的 kill_timeout（未保存时为 PM2 默认值）；仅来自 jlist 的运行态才有。 */
    pm2KillTimeoutMs?: number;
}

export interface RuntimeScope {
    cwd: string;
    databasePath: string;
    configPath: string;
    opencodePath: string;
    home: string;
    pm2Home: string;
    managementLockPath: string;
}

export interface OpenCodeRuntimeDiagnostic {
    ok: boolean;
    executable: string;
    version: string | null;
    error: string | null;
}

export interface GatewayDiagnostic {
    pm2Installed: boolean;
    processFound: boolean;
    status: string | null;
    pid: number | null;
    ready: boolean;
    runningVersion: string | null;
    gatewayEntry: string | null;
    gatewayPackageVersion: string | null;
    logRotationInstalled: boolean;
    startupConfigured: boolean | null;
    currentScope: RuntimeScope;
    gatewayScope: RuntimeScope | null;
    scopeMatches: boolean;
    gatewayOpenCode: OpenCodeRuntimeDiagnostic | null;
}

export type EnsureGatewayResult =
    | { ok: true; action: "already-running" | "started" | "restarted" }
    | { ok: false; reason: "pm2-not-installed" };

export interface GatewayMaintenanceState {
    wasRunning: boolean;
    env?: NodeJS.ProcessEnv;
    cwd?: string;
}

export interface GatewayMaintenanceResult<T> {
    result: T;
    wasRunning: boolean;
    restarted: boolean;
    keptStopped: boolean;
}

/** 停机前后的运行中工作检查；停机会中断并重置运行中任务，所以不能只在停机后检查。 */
export interface GatewayMaintenanceWorkGuard {
    assertIdleBeforeStop(): number;
    assertNoRunsStartedSince(baseline: number): void;
}

export function resolveGatewayEntry(): string {
    const override = process.env.SUPERTASK_GATEWAY_ENTRY;
    if (override) {
        if (!existsSync(override)) throw new Error(`[supertask] Gateway entry not found: ${override}`);
        return override;
    }

    const candidates = [
        join(__dirname, "../gateway/index.js"),
        join(__dirname, "../gateway/index.ts"),
    ];
    const entry = candidates.find((candidate) => existsSync(candidate));
    if (!entry) throw new Error(`[supertask] Gateway entry not found. Checked: ${candidates.join(", ")}`);
    return entry;
}

export function runtimeHome(env: NodeJS.ProcessEnv): string {
    return resolve(env.HOME || homedir());
}

export function runtimePath(value: string, cwd: string): string {
    return resolve(cwd, value);
}

export function databasePath(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
    return env.SUPERTASK_DB_PATH
        ? runtimePath(env.SUPERTASK_DB_PATH, cwd)
        : join(runtimeHome(env), ".local/share/opencode/tasks.db");
}

function versionFile(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string {
    return env.SUPERTASK_VERSION_FILE
        ? runtimePath(env.SUPERTASK_VERSION_FILE, cwd)
        : join(runtimeHome(env), ".local/share/opencode/supertask-gateway-version");
}

export function getRunningVersion(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | null {
    try {
        const path = versionFile(env, cwd);
        if (!existsSync(path)) return null;
        return readFileSync(path, "utf-8").trim() || null;
    } catch {
        return null;
    }
}

export function writeRunningVersion(
    version: string,
    env: NodeJS.ProcessEnv = process.env,
    cwd = process.cwd(),
): void {
    const path = versionFile(env, cwd);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, version, "utf-8");
}

export function packageVersionFromGatewayEntry(gatewayEntry: string | null): string | null {
    if (gatewayEntry === null) return null;
    let directory = dirname(gatewayEntry);
    for (let depth = 0; depth < 6; depth += 1) {
        const packagePath = join(directory, "package.json");
        if (existsSync(packagePath)) {
            try {
                const pkg = JSON.parse(readFileSync(packagePath, "utf8")) as {
                    name?: unknown;
                    version?: unknown;
                };
                if (pkg.name === "opencode-supertask" && typeof pkg.version === "string") {
                    return pkg.version;
                }
            } catch {}
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    return null;
}

export function resolveRuntimeExecutable(command: string, env: NodeJS.ProcessEnv, cwd: string): string {
    if (isAbsolute(command) || command.includes("/")) return runtimePath(command, cwd);
    for (const entry of (env.PATH ?? "").split(delimiter)) {
        if (!entry) continue;
        const candidate = resolve(cwd, entry, command);
        try {
            accessSync(candidate, constants.X_OK);
            return candidate;
        } catch {}
    }
    return command;
}

export function findBunPath(): string {
    const override = process.env.SUPERTASK_BUN_BIN;
    if (override) return override;
    try {
        const command = process.platform === "win32" ? "where bun" : "which bun";
        return execSync(command, { stdio: "pipe" }).toString().trim().split("\n")[0];
    } catch {
        return process.execPath;
    }
}

export function pm2Bin(env: NodeJS.ProcessEnv = process.env): string {
    return env.SUPERTASK_PM2_BIN
        ?? (process.platform === "win32" ? "pm2.cmd" : "pm2");
}

export function pm2CommandTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    const configured = Number(env.SUPERTASK_PM2_COMMAND_TIMEOUT_MS ?? 15_000);
    return Number.isFinite(configured) && configured > 0 ? configured : 15_000;
}

export function resolvePm2Bin(env: NodeJS.ProcessEnv = process.env): string {
    const configured = pm2Bin(env);
    if (isAbsolute(configured)) return configured;
    const result = spawnSync("which", [configured], { encoding: "utf8", env });
    const resolved = result.status === 0 ? result.stdout.trim().split("\n")[0] : "";
    if (!resolved) throw new Error(`[supertask] 无法解析 pm2 可执行文件: ${configured}`);
    return resolved;
}

export function launchAgentPath(): string {
    return process.env.SUPERTASK_LAUNCH_AGENT_PATH
        ?? join(runtimeHome(process.env), "Library/LaunchAgents", `${MAC_LAUNCH_AGENT_LABEL}.plist`);
}

export function launchctlBin(): string {
    return process.env.SUPERTASK_LAUNCHCTL_BIN ?? "launchctl";
}

export function systemctlBin(env: NodeJS.ProcessEnv = process.env): string {
    return env.SUPERTASK_SYSTEMCTL_BIN ?? "systemctl";
}

export function xmlEscape(value: string): string {
    return value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&apos;");
}

export function xmlUnescape(value: string): string {
    return value
        .replaceAll("&apos;", "'")
        .replaceAll("&quot;", '"')
        .replaceAll("&gt;", ">")
        .replaceAll("&lt;", "<")
        .replaceAll("&amp;", "&");
}

export function plistValue(contents: string, key: string): string | null {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = contents.match(new RegExp(`<key>\\s*${escapedKey}\\s*</key>\\s*<string>([^<]*)</string>`));
    return match?.[1] ? xmlUnescape(match[1]) : null;
}

export function isPm2Installed(env: NodeJS.ProcessEnv = process.env): boolean {
    const result = spawnSync(pm2Bin(env), ["--version"], {
        stdio: "ignore",
        env,
        shell: process.platform === "win32",
        timeout: pm2CommandTimeoutMs(env),
        killSignal: "SIGKILL",
    });
    return result.status === 0;
}

export function installPm2(): boolean {
    console.log("[supertask] Installing pm2...");
    try {
        execSync("npm install -g pm2", { stdio: "inherit" });
        return true;
    } catch {
        try {
            execSync("bun install -g pm2", { stdio: "inherit" });
            return true;
        } catch {
            return false;
        }
    }
}

function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
    const lookup = process.platform === "win32" ? "where" : "which";
    const result = spawnSync(lookup, [command], { encoding: "utf8", env });
    return result.status === 0 ? result.stdout.trim().split("\n")[0] || null : null;
}

function npmPreferredEnvironment(
    baseEnv: NodeJS.ProcessEnv = process.env,
): { command: string; env: NodeJS.ProcessEnv } | null {
    if (process.platform === "win32") return null;
    const npm = resolveCommand("npm", baseEnv) ?? resolveCommand("npm", process.env);
    const node = resolveCommand("node", baseEnv) ?? resolveCommand("node", process.env);
    if (!npm || !node) return null;
    let command: string;
    try {
        command = resolvePm2Bin(baseEnv);
    } catch {
        return null;
    }
    const existingPathEntries = (baseEnv.PATH ?? "").split(delimiter).filter(Boolean);
    const path = [...new Set([
        dirname(command),
        dirname(npm),
        dirname(node),
        ...existingPathEntries,
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
    ])].join(delimiter);
    return { command, env: { ...baseEnv, PATH: path } };
}

export function pm2Exec(
    args: string[],
    options: { preferNpm?: boolean; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): { ok: boolean; output: string } {
    const baseEnv = options.env ?? process.env;
    const npmEnvironment = options.preferNpm ? npmPreferredEnvironment(baseEnv) : null;
    const effectiveEnv = npmEnvironment?.env ?? baseEnv;
    const result = spawnSync(npmEnvironment?.command ?? pm2Bin(effectiveEnv), args, {
        stdio: ["pipe", "pipe", "pipe"],
        encoding: "utf-8",
        env: effectiveEnv,
        shell: process.platform === "win32",
        timeout: options.timeoutMs ?? pm2CommandTimeoutMs(effectiveEnv),
        killSignal: "SIGKILL",
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (result.error) return { ok: false, output: result.error.message };
    return { ok: result.status === 0, output };
}

export function requirePm2(
    args: string[],
    action: string,
    options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): string {
    const result = pm2Exec(args, options);
    if (!result.ok) throw new Error(`[supertask] ${action} failed: ${result.output || "unknown pm2 error"}`);
    return result.output;
}

export function ensurePm2LogRotation(env: NodeJS.ProcessEnv = process.env): boolean {
    if (!isPm2Installed(env)) return false;
    const installed = pm2JsonList(env).some((item) => item.name === "pm2-logrotate");
    if (!installed) {
        const result = pm2Exec(["install", "pm2-logrotate"], { preferNpm: true, env });
        if (!result.ok) return false;
    }

    for (const [key, value] of [
        ["max_size", "10M"],
        ["retain", "7"],
        ["compress", "true"],
        ["workerInterval", "3600"],
    ] as const) {
        const result = pm2Exec(["set", `pm2-logrotate:${key}`, value], { env });
        if (!result.ok) return false;
    }
    return true;
}

export function pm2JsonList(env: NodeJS.ProcessEnv = process.env): Pm2Process[] {
    const output = requirePm2(["jlist"], "pm2 jlist", { env });
    try {
        const parsed = JSON.parse(output) as unknown;
        if (!Array.isArray(parsed)) throw new Error("result is not an array");
        return parsed as Pm2Process[];
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`[supertask] Invalid pm2 jlist output: ${message}`);
    }
}

export function savePm2State(env: NodeJS.ProcessEnv = process.env): void {
    requirePm2(["save"], "pm2 save", { env });
}

function gatewayEntryFromProcess(processInfo: Pm2Process | undefined): string | null {
    const args = processInfo?.pm2_env?.args ?? processInfo?.args;
    const candidates = Array.isArray(args) ? [...args].reverse() : typeof args === "string" ? [args] : [];
    const savedCwd = processInfo?.pm2_env?.pm_cwd ?? processInfo?.pm_cwd;
    for (const candidate of candidates) {
        const path = typeof savedCwd === "string" ? runtimePath(candidate, savedCwd) : candidate;
        if (existsSync(path)) return resolve(path);
    }
    return null;
}

function gatewayEnvironmentFromProcess(processInfo: Pm2Process | undefined): NodeJS.ProcessEnv {
    const saved = processInfo?.pm2_env?.env ?? processInfo?.env;
    if (!saved) return { ...process.env };

    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(saved)) {
        if (typeof value === "string") env[key] = value;
    }
    return env;
}

export function gatewayRuntimeFromProcess(processInfo: Pm2Process | undefined): GatewayRuntime | null {
    const gatewayEntry = gatewayEntryFromProcess(processInfo);
    if (!gatewayEntry) return null;
    const savedBunPath = processInfo?.pm2_env?.pm_exec_path ?? processInfo?.pm_exec_path;
    const savedCwd = processInfo?.pm2_env?.pm_cwd ?? processInfo?.pm_cwd;
    const savedEnv = gatewayEnvironmentFromProcess(processInfo);
    if (typeof savedBunPath !== "string" || typeof savedCwd !== "string") return null;
    try {
        accessSync(savedBunPath, constants.X_OK);
        if (!statSync(savedCwd).isDirectory()) return null;
        if (spawnSync(savedBunPath, ["--version"], {
            stdio: "ignore",
            env: savedEnv,
            timeout: pm2CommandTimeoutMs(savedEnv),
            killSignal: "SIGKILL",
        }).status !== 0) return null;
    } catch {
        return null;
    }
    const killTimeout = processInfo?.pm2_env?.kill_timeout ?? processInfo?.kill_timeout;
    return {
        gatewayEntry,
        bunPath: savedBunPath,
        cwd: resolve(savedCwd),
        env: savedEnv,
        killTimeoutMs: Number.isInteger(killTimeout) && killTimeout! >= 5000
            ? killTimeout
            : undefined,
        pm2KillTimeoutMs: Number.isInteger(killTimeout) ? killTimeout : PM2_DEFAULT_KILL_TIMEOUT_MS,
    };
}

export function hasRestorableSavedGatewayRuntime(processInfo: Pm2Process | undefined): boolean {
    return gatewayRuntimeFromProcess(processInfo) !== null;
}

export function currentGatewayRuntime(gatewayEntry = resolveGatewayEntry()): GatewayRuntime {
    return {
        gatewayEntry: resolve(gatewayEntry),
        bunPath: resolve(findBunPath()),
        cwd: process.cwd(),
        env: { ...process.env },
    };
}

const REFRESHABLE_PLATFORM_ENV_KEYS = new Set([
    "SUPERTASK_API_TOKEN",
    "SUPERTASK_WEBHOOK_URL",
    "SUPERTASK_WEBHOOK_SECRET",
    "SUPERTASK_RUNNER",
    "SUPERTASK_DEFAULT_MODEL",
    "SUPERTASK_ALLOW_INSECURE_HTTP",
]);

export function refreshGatewayExecutionEnvironment(
    runtime: GatewayRuntime,
    gatewayEntry: string,
): GatewayRuntime {
    const env = { ...process.env };

    // The explicit install/upgrade command is the point where users expect a
    // Gateway to pick up the same OpenCode/provider environment as their shell.
    // Keep daemon identity and SuperTask scope pinned to the proven old runtime;
    // everything else (including OPENCODE_*, XDG_* and provider credentials)
    // comes from the invoking environment. Platform auth/webhook/runner keys
    // update when explicitly passed in the invoking shell (empty string clears),
    // and otherwise preserve the saved runtime value across normal upgrades.
    for (const key of new Set([
        ...Object.keys(runtime.env).filter((name) => name.startsWith("SUPERTASK_")),
        ...Object.keys(env).filter((name) => name.startsWith("SUPERTASK_")),
        "HOME",
        "PATH",
        "PM2_HOME",
    ])) {
        if (REFRESHABLE_PLATFORM_ENV_KEYS.has(key)) {
            if (Object.prototype.hasOwnProperty.call(process.env, key)) {
                const incoming = process.env[key];
                if (!incoming) delete env[key];
                else env[key] = incoming;
            } else if (runtime.env[key] !== undefined) {
                env[key] = runtime.env[key];
            } else {
                delete env[key];
            }
            continue;
        }
        const value = runtime.env[key];
        if (value === undefined) delete env[key];
        else env[key] = value;
    }

    return {
        ...runtime,
        gatewayEntry: resolve(gatewayEntry),
        env,
    };
}

function queryGatewayLock<T>(
    path: string,
    query: (database: Database) => T,
    fallback: T,
): T {
    if (!existsSync(path)) return fallback;
    let database: Database | null = null;
    try {
        database = new Database(path, { readonly: true });
        return query(database);
    } catch {
        return fallback;
    } finally {
        database?.close();
    }
}

export function isGatewayReady(expectedPid?: number, path = databasePath()): boolean {
    return queryGatewayLock(path, (database) => {
        const row = database.query(
            "SELECT pid, heartbeat_at, ready_at FROM gateway_lock WHERE id = 1",
        ).get() as { pid: number; heartbeat_at: number; ready_at: number | null } | null;
        if (!row || row.ready_at == null) return false;
        if (expectedPid !== undefined && row.pid !== expectedPid) return false;
        const ageMs = Date.now() - row.heartbeat_at;
        return ageMs >= -5000 && ageMs < GATEWAY_LOCK_STALE_MS;
    }, false);
}

export function gatewayVersionFromLock(expectedPid: number, path: string): string | null | undefined {
    return queryGatewayLock(path, (database) => {
        const row = database.query(
            "SELECT pid, version FROM gateway_lock WHERE id = 1",
        ).get() as { pid: number; version: string | null } | null;
        if (!row || row.pid !== expectedPid) return undefined;
        return row.version;
    }, undefined);
}

function readyTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
    const value = Number(env.SUPERTASK_GATEWAY_READY_TIMEOUT_MS ?? 30_000);
    return Number.isFinite(value) && value > 0 ? value : 30_000;
}

export function waitForGatewayReady(
    pid: number,
    path = databasePath(),
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    const deadline = Date.now() + readyTimeoutMs(env);
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < deadline) {
        if (isGatewayReady(pid, path)) return true;
        Atomics.wait(sleeper, 0, 0, 100);
    }
    return isGatewayReady(pid, path);
}
