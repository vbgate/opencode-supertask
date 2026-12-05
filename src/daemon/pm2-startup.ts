import { spawnSync } from "child_process";
import {
    accessSync,
    chmodSync,
    constants,
    existsSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "fs";
import { userInfo } from "os";
import { dirname, join, resolve } from "path";
import { fileURLToPath } from "url";
import {
    MAC_LAUNCH_AGENT_LABEL,
    PROCESS_NAME,
    currentGatewayRuntime,
    findBunPath,
    gatewayRuntimeFromProcess,
    hasRestorableSavedGatewayRuntime,
    launchAgentPath,
    launchctlBin,
    plistValue,
    pm2CommandTimeoutMs,
    resolvePm2Bin,
    runtimeHome,
    systemctlBin,
    xmlEscape,
    xmlUnescape,
    type GatewayRuntime,
    type Pm2Process,
} from "./pm2-cli";
import {
    currentScope,
    managementLockPath,
    runtimeScope,
    scopesMatch,
} from "./pm2-scope";

const __dirname = dirname(fileURLToPath(import.meta.url));

export function resolvePm2SupervisorEntry(baseDir = __dirname): string {
    const override = process.env.SUPERTASK_PM2_SUPERVISOR_ENTRY;
    if (override) {
        if (!existsSync(override)) throw new Error(`[supertask] PM2 supervisor entry not found: ${override}`);
        return resolve(override);
    }
    const candidates = [
        join(baseDir, "pm2-supervisor.js"),
        join(baseDir, "pm2-supervisor.ts"),
        join(baseDir, "../daemon/pm2-supervisor.js"),
        join(baseDir, "../daemon/pm2-supervisor.ts"),
    ];
    const entry = candidates.find((candidate) => existsSync(candidate));
    if (!entry) throw new Error(`[supertask] PM2 supervisor entry not found. Checked: ${candidates.join(", ")}`);
    return resolve(entry);
}

function readRestorableDumpGatewayRuntime(pm2Home: string): GatewayRuntime | null {
    const dump = JSON.parse(readFileSync(join(pm2Home, "dump.pm2"), "utf8")) as unknown;
    if (!Array.isArray(dump)) return null;
    const gateway = (dump as Pm2Process[]).find((item) => item.name === PROCESS_NAME);
    const runtime = gatewayRuntimeFromProcess(gateway);
    return runtime && hasRestorableSavedGatewayRuntime(gateway) ? runtime : null;
}

export function isMacLaunchAgentConfigured(
    expectedPm2Home?: string,
    expectedRuntime?: GatewayRuntime,
): boolean {
    if (typeof process.getuid !== "function") return false;
    const plistPath = launchAgentPath();
    if (!existsSync(plistPath)) return false;

    try {
        const contents = readFileSync(plistPath, "utf8");
        const argumentsBlock = contents.match(
            /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/,
        )?.[1];
        const programArguments = argumentsBlock
            ? [...argumentsBlock.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => xmlUnescape(match[1]))
            : [];
        const bunPath = programArguments[0];
        const supervisorEntry = programArguments[1];
        const pm2Path = programArguments[2];
        const pm2Home = plistValue(contents, "PM2_HOME");
        const managementLock = plistValue(contents, "SUPERTASK_PM2_MANAGEMENT_LOCK");
        if (!bunPath || !supervisorEntry || !pm2Path || !pm2Home || !managementLock) return false;
        if (expectedPm2Home && resolve(pm2Home) !== resolve(expectedPm2Home)) return false;
        const expectedManagementLock = expectedRuntime
            ? managementLockPath(expectedRuntime.env, expectedRuntime.cwd)
            : process.env.SUPERTASK_PM2_MANAGEMENT_LOCK
                ? managementLockPath()
                : join(expectedPm2Home ?? currentScope().pm2Home, "supertask-gateway.manage.sqlite");
        if (managementLock !== expectedManagementLock) return false;

        accessSync(bunPath, constants.X_OK);
        accessSync(supervisorEntry, constants.R_OK);
        accessSync(pm2Path, constants.X_OK);
        if (spawnSync(bunPath, ["--version"], {
            stdio: "ignore",
            timeout: pm2CommandTimeoutMs(),
            killSignal: "SIGKILL",
        }).status !== 0) return false;
        if (spawnSync(pm2Path, ["--version"], {
            stdio: "ignore",
            env: { ...process.env, PM2_HOME: pm2Home },
            timeout: pm2CommandTimeoutMs(),
            killSignal: "SIGKILL",
        }).status !== 0) return false;

        const loaded = spawnSync(
            launchctlBin(),
            ["print", `gui/${process.getuid()}/${MAC_LAUNCH_AGENT_LABEL}`],
            {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
                timeout: pm2CommandTimeoutMs(),
                killSignal: "SIGKILL",
            },
        );
        if (loaded.status !== 0) return false;
        if (!loaded.stdout.includes("state = running")) return false;
        if (!loaded.stdout.includes(`path = ${plistPath}`)) return false;
        if (!loaded.stdout.includes(`program = ${bunPath}`)) return false;

        const dumpRuntime = readRestorableDumpGatewayRuntime(pm2Home);
        if (!dumpRuntime) return false;
        return expectedRuntime === undefined || (
            dumpRuntime.gatewayEntry === expectedRuntime.gatewayEntry
            && dumpRuntime.bunPath === expectedRuntime.bunPath
            && dumpRuntime.cwd === expectedRuntime.cwd
            && scopesMatch(runtimeScope(dumpRuntime), runtimeScope(expectedRuntime))
        );
    } catch {
        return false;
    }
}

function bootstrapMacLaunchAgent(domain: string, path: string) {
    const retryDeadline = Date.now() + 2_000;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    let result = spawnSync(launchctlBin(), ["bootstrap", domain, path], {
        encoding: "utf8",
        timeout: pm2CommandTimeoutMs(),
        killSignal: "SIGKILL",
    });

    while (result.status !== 0 && Date.now() < retryDeadline) {
        const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
        if (result.status !== 5 && !output.includes("Bootstrap failed: 5:")) break;
        Atomics.wait(sleeper, 0, 0, 100);
        result = spawnSync(launchctlBin(), ["bootstrap", domain, path], {
            encoding: "utf8",
            timeout: pm2CommandTimeoutMs(),
            killSignal: "SIGKILL",
        });
    }

    return result;
}

export function installMacLaunchAgent(expectedRuntime = currentGatewayRuntime()): string {
    if (typeof process.getuid !== "function") {
        throw new Error("[supertask] 当前运行时无法获取 macOS 用户 ID");
    }

    const path = launchAgentPath();
    const home = runtimeHome(expectedRuntime.env);
    const pm2Home = runtimeScope(expectedRuntime).pm2Home;
    const managementLock = managementLockPath(expectedRuntime.env, expectedRuntime.cwd);
    const environmentPath = expectedRuntime.env.PATH
        ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
    const bunPath = findBunPath();
    const supervisorEntry = resolvePm2SupervisorEntry();
    const pm2Path = resolvePm2Bin();
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${MAC_LAUNCH_AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xmlEscape(bunPath)}</string>
      <string>${xmlEscape(supervisorEntry)}</string>
      <string>${xmlEscape(pm2Path)}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>EnvironmentVariables</key>
    <dict>
      <key>HOME</key>
      <string>${xmlEscape(home)}</string>
      <key>PATH</key>
      <string>${xmlEscape(environmentPath)}</string>
      <key>PM2_HOME</key>
      <string>${xmlEscape(pm2Home)}</string>
      <key>SUPERTASK_PM2_MANAGEMENT_LOCK</key>
      <string>${xmlEscape(managementLock)}</string>
    </dict>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(join(pm2Home, "supertask-launchd-error.log"))}</string>
    <key>StandardOutPath</key>
    <string>${xmlEscape(join(pm2Home, "supertask-launchd-output.log"))}</string>
  </dict>
</plist>
`;
    const domain = `gui/${process.getuid()}`;
    const previousPlist = existsSync(path) ? readFileSync(path) : null;
    const wasLoaded = previousPlist != null && spawnSync(
        launchctlBin(),
        ["print", `${domain}/${MAC_LAUNCH_AGENT_LABEL}`],
        {
            stdio: "ignore",
            timeout: pm2CommandTimeoutMs(),
            killSignal: "SIGKILL",
        },
    ).status === 0;

    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, plist, { mode: 0o600 });
    chmodSync(path, 0o600);

    spawnSync(launchctlBin(), ["bootout", `${domain}/${MAC_LAUNCH_AGENT_LABEL}`], {
        stdio: "ignore",
        timeout: pm2CommandTimeoutMs(),
        killSignal: "SIGKILL",
    });
    const loaded = bootstrapMacLaunchAgent(domain, path);
    const configuredVerifyTimeout = Number(process.env.SUPERTASK_LAUNCH_AGENT_VERIFY_TIMEOUT_MS ?? 2_000);
    const verifyTimeoutMs = Number.isFinite(configuredVerifyTimeout) && configuredVerifyTimeout > 0
        ? configuredVerifyTimeout
        : 2_000;
    const verifyDeadline = Date.now() + verifyTimeoutMs;
    const sleeper = new Int32Array(new SharedArrayBuffer(4));
    let verified = loaded.status === 0 && isMacLaunchAgentConfigured(pm2Home, expectedRuntime);
    while (loaded.status === 0 && !verified && Date.now() < verifyDeadline) {
        Atomics.wait(sleeper, 0, 0, 100);
        verified = isMacLaunchAgentConfigured(pm2Home, expectedRuntime);
    }
    if (loaded.status !== 0 || !verified) {
        const output = loaded.status === 0
            ? "supervisor 未保持 running 或 PM2 dump 不可恢复"
            : `${loaded.stdout ?? ""}${loaded.stderr ?? ""}`.trim();
        if (loaded.status === 0) {
            spawnSync(launchctlBin(), ["bootout", `${domain}/${MAC_LAUNCH_AGENT_LABEL}`], {
                stdio: "ignore",
                timeout: pm2CommandTimeoutMs(),
                killSignal: "SIGKILL",
            });
        }
        if (previousPlist == null) rmSync(path, { force: true });
        else {
            writeFileSync(path, previousPlist, { mode: 0o600 });
            chmodSync(path, 0o600);
        }

        let rollbackFailure = "";
        if (wasLoaded && previousPlist != null) {
            const restored = bootstrapMacLaunchAgent(domain, path);
            if (restored.status !== 0) {
                rollbackFailure = `；旧 LaunchAgent 恢复失败: ${`${restored.stdout ?? ""}${restored.stderr ?? ""}`.trim() || `退出码 ${restored.status}`}`;
            }
        }
        throw new Error(`[supertask] macOS LaunchAgent 加载失败: ${output || `退出码 ${loaded.status}`}${rollbackFailure}`);
    }
    return path;
}

export function removeMacLaunchAgent(): void {
    if (typeof process.getuid !== "function") return;
    const path = launchAgentPath();
    const domain = `gui/${process.getuid()}`;
    const loaded = spawnSync(
        launchctlBin(),
        ["print", `${domain}/${MAC_LAUNCH_AGENT_LABEL}`],
        {
            stdio: "ignore",
            timeout: pm2CommandTimeoutMs(),
            killSignal: "SIGKILL",
        },
    );
    if (loaded.error) {
        throw new Error(`[supertask] 无法确认 macOS LaunchAgent 状态: ${loaded.error.message}`);
    }
    if (loaded.status === 0) {
        const removed = spawnSync(
            launchctlBin(),
            ["bootout", `${domain}/${MAC_LAUNCH_AGENT_LABEL}`],
            {
                encoding: "utf8",
                timeout: pm2CommandTimeoutMs(),
                killSignal: "SIGKILL",
            },
        );
        if (removed.status !== 0 || removed.error) {
            const output = `${removed.stdout ?? ""}${removed.stderr ?? ""}`.trim();
            throw new Error(
                `[supertask] Gateway 已从 PM2 与 dump 中移除，但 macOS LaunchAgent 停止失败: `
                + (output || removed.error?.message || `退出码 ${removed.status}`),
            );
        }
    }
    rmSync(path, { force: true });
}

export function systemdUnitMatchesPm2Home(unitContent: string, expectedPm2Home: string): boolean {
    const normalizedExpected = resolve(expectedPm2Home);
    const envAssignPattern = /(?<![A-Za-z0-9_])PM2_HOME=(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))/g;
    let match: RegExpExecArray | null;
    while ((match = envAssignPattern.exec(unitContent)) !== null) {
        const rawValue = (match[1] ?? match[2] ?? match[3] ?? "").trim();
        if (rawValue && resolve(rawValue) === normalizedExpected) {
            return true;
        }
    }
    return false;
}

export function isLinuxStartupConfigured(
    env: NodeJS.ProcessEnv = process.env,
    cwd = process.cwd(),
    expectedRuntime?: GatewayRuntime,
): boolean {
    const unit = env.SUPERTASK_PM2_SYSTEMD_UNIT ?? `pm2-${userInfo().username}.service`;
    const enabled = spawnSync(systemctlBin(env), ["is-enabled", unit], {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: pm2CommandTimeoutMs(env),
        killSignal: "SIGKILL",
    });
    if (enabled.status !== 0 || enabled.stdout.trim() !== "enabled") return false;

    const contents = spawnSync(systemctlBin(env), ["cat", unit], {
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "ignore"],
        timeout: pm2CommandTimeoutMs(env),
        killSignal: "SIGKILL",
    });
    if (contents.status !== 0) return false;
    const expectedPm2Home = runtimeScope({ cwd, env }).pm2Home;
    if (!contents.stdout.includes("resurrect") || !systemdUnitMatchesPm2Home(contents.stdout, expectedPm2Home)) {
        return false;
    }
    try {
        const runtime = readRestorableDumpGatewayRuntime(expectedPm2Home);
        if (!runtime) return false;
        return runtime.cwd === resolve(cwd)
            && scopesMatch(runtimeScope(runtime), runtimeScope({ cwd, env }))
            && (expectedRuntime === undefined || (
                runtime.gatewayEntry === expectedRuntime.gatewayEntry
                && runtime.bunPath === expectedRuntime.bunPath
            ));
    } catch {
        return false;
    }
}
