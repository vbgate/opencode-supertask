import { spawn } from 'child_process';
import { readdirSync, readFileSync } from 'fs';
import { constants as osConstants } from 'os';
import {
    drainProofForIdentity,
    isLaunchIdentity,
    isMatchingDrainProofAck,
    LAUNCH_IDENTITY_ARGUMENT,
} from '@core/launch-protocol';

const RELEASE_MESSAGE = 'START';
const INITIAL_GROUP_PROBE_DELAY_MS = 1_000;
const MAX_GROUP_PROBE_DELAY_MS = 5_000;
const GROUP_PROBE_TIMEOUT_MS = 2_000;
const MAX_PS_OUTPUT_CHARS = 4 * 1024 * 1024;
const DRAIN_PROOF_ACK_TIMEOUT_MS = 10_000;

export type PsProbeResult = { output: string; inspectionPid: number | undefined } | null;
export type PsProbeRunner = (args: string[]) => Promise<PsProbeResult>;

export interface LauncherArgParseResult {
    ok: boolean;
    launchIdentity: string | null;
    executable?: string;
    args?: string[];
    error?: string;
}

export function parseLauncherArgs(rawArgs: string[]): LauncherArgParseResult {
    const launcherArgs = [...rawArgs];
    let launchIdentity: string | null = null;
    if (launcherArgs[0] === LAUNCH_IDENTITY_ARGUMENT) {
        if (!isLaunchIdentity(launcherArgs[1])) {
            return {
                ok: false,
                launchIdentity: null,
                error: 'supertask launcher: missing launch identity',
            };
        }
        launchIdentity = launcherArgs[1];
        launcherArgs.splice(0, 2);
    }
    const [executable, ...args] = launcherArgs;
    if (!executable) {
        return {
            ok: false,
            launchIdentity,
            error: 'supertask launcher: missing OpenCode executable',
        };
    }
    return {
        ok: true,
        launchIdentity,
        executable,
        args,
    };
}

export function signalExitCode(signal: NodeJS.Signals): number {
    const signalNumber = osConstants.signals[signal];
    return typeof signalNumber === 'number' && signalNumber > 0 ? 128 + signalNumber : 128;
}

export function waitForRelease(
    stdin: NodeJS.ReadableStream = process.stdin,
    onReleased?: () => void,
): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        let input = '';
        const finish = (released: boolean) => {
            if (settled) return;
            settled = true;
            stdin.removeAllListeners();
            if (released) onReleased?.();
            resolve(released);
        };

        stdin.setEncoding('utf8');
        stdin.on('data', (chunk: string | Buffer) => {
            input += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
            const newline = input.indexOf('\n');
            if (newline >= 0) finish(input.slice(0, newline).trim() === RELEASE_MESSAGE);
        });
        stdin.once('end', () => finish(false));
        stdin.once('error', () => finish(false));
        stdin.resume();
    });
}

export interface LinuxProcProbeDeps {
    selfPid?: number;
    readProcDir?: () => string[];
    readProcStat?: (pidEntry: string) => string;
}

export function hasOtherProcessGroupMembersLinuxProc(
    deps: LinuxProcProbeDeps = {},
): boolean | null {
    const selfPid = deps.selfPid ?? process.pid;
    const readDir = deps.readProcDir ?? (() => readdirSync('/proc'));
    const readStat = deps.readProcStat ?? ((entry: string) => readFileSync(`/proc/${entry}/stat`, 'utf8'));
    const maxStablePasses = 3;
    try {
        for (let pass = 0; pass < maxStablePasses; pass += 1) {
            const entries = readDir();
            let sawSelf = false;
            let sawStatRace = false;
            for (const entry of entries) {
                if (!/^\d+$/.test(entry)) continue;
                const pid = Number(entry);
                let stat: string;
                try {
                    stat = readStat(entry);
                } catch (error) {
                    const code = (error as NodeJS.ErrnoException | null)?.code;
                    const msg = error instanceof Error ? error.message : String(error);
                    // 目标 PID 在快照枚举后退出（ENOENT/ESRCH）时可能已派生新子进程，标记竞态触发稳定重扫；
                    // 其他用户进程的权限错误（EACCES/EPERM）不属同组派生子进程，直接跳过。
                    if (code === 'ENOENT' || code === 'ESRCH' || (!code && /\b(ENOENT|ESRCH)\b/.test(msg))) {
                        sawStatRace = true;
                    }
                    continue;
                }
                if (pid === selfPid) {
                    sawSelf = true;
                    continue;
                }
                const closeParen = stat.lastIndexOf(')');
                if (closeParen < 0) continue;
                const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
                const processGroupId = Number(fields[2]);
                if (processGroupId === selfPid) return true;
            }
            if (!sawSelf) return null;
            if (!sawStatRace) return false;
        }
        return null;
    } catch {
        return null;
    }
}

export interface RunPsProbeOptions {
    command?: string;
    timeoutMs?: number;
    maxOutputChars?: number;
}

export function runPsProbe(
    args: string[],
    options: RunPsProbeOptions = {},
): Promise<PsProbeResult> {
    const command = options.command ?? 'ps';
    const timeoutMs = options.timeoutMs ?? GROUP_PROBE_TIMEOUT_MS;
    const maxOutputChars = options.maxOutputChars ?? MAX_PS_OUTPUT_CHARS;
    return new Promise((resolve) => {
        let inspection: ReturnType<typeof spawn>;
        try {
            inspection = spawn(command, args, {
                stdio: ['ignore', 'pipe', 'ignore'],
            });
        } catch {
            resolve(null);
            return;
        }
        const stdout = inspection.stdout;
        if (!stdout) {
            resolve(null);
            return;
        }
        let output = '';
        let settled = false;
        const finish = (result: PsProbeResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(result);
        };
        const timeout = setTimeout(() => {
            inspection.kill('SIGKILL');
            finish(null);
        }, timeoutMs);

        stdout.setEncoding('utf8');
        stdout.on('data', (chunk: string) => {
            output += chunk;
            if (output.length <= maxOutputChars) return;
            inspection.kill('SIGKILL');
            finish(null);
        });
        inspection.once('error', () => finish(null));
        inspection.once('close', (code) => {
            if (code !== 0) {
                finish(null);
                return;
            }
            finish({ output, inspectionPid: inspection.pid });
        });
    });
}

export interface ProcessGroupProbeDeps {
    platform?: NodeJS.Platform;
    selfPid?: number;
    linuxProcProbe?: () => boolean | null;
    psProbe?: PsProbeRunner;
}

export async function hasOtherProcessGroupMembers(
    deps: ProcessGroupProbeDeps = {},
): Promise<boolean | null> {
    const platform = deps.platform ?? process.platform;
    const selfPid = deps.selfPid ?? process.pid;
    const psProbe = deps.psProbe ?? ((args: string[]) => runPsProbe(args));

    if (platform === 'linux') {
        const procResult = deps.linuxProcProbe
            ? deps.linuxProcProbe()
            : hasOtherProcessGroupMembersLinuxProc({ selfPid });
        if (procResult !== null) return procResult;
    }

    if (platform === 'darwin') {
        const groupProbe = await psProbe(['-g', String(selfPid), '-o', 'pid=']);
        if (groupProbe) {
            const pids = groupProbe.output
                .split('\n')
                .map((line) => line.trim())
                .filter((line) => /^\d+$/.test(line))
                .map(Number);
            if (pids.includes(selfPid)) {
                return pids.some((pid) => pid !== selfPid && pid !== groupProbe.inspectionPid);
            }
        }
    }

    const allProbe = await psProbe(['-axo', 'pid=,pgid=']);
    if (!allProbe) return null;
    let sawSelf = false;
    for (const line of allProbe.output.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(\d+)$/);
        if (!match) continue;
        const pid = Number(match[1]);
        const processGroupId = Number(match[2]);
        if (pid === selfPid) {
            sawSelf = true;
            continue;
        }
        if (pid !== allProbe.inspectionPid && processGroupId === selfPid) {
            return true;
        }
    }
    return sawSelf ? false : null;
}

export interface ProcessGroupDrainOptions {
    probe?: () => Promise<boolean | null>;
    delay?: (milliseconds: number) => Promise<void>;
    initialDelayMs?: number;
    maxDelayMs?: number;
}

export async function waitForProcessGroupDrain(
    options: ProcessGroupDrainOptions = {},
): Promise<void> {
    if (process.platform === 'win32') return;

    const probe = options.probe ?? hasOtherProcessGroupMembers;
    const delay = options.delay ?? Bun.sleep;
    const maxDelayMs = options.maxDelayMs ?? MAX_GROUP_PROBE_DELAY_MS;
    let probeDelayMs = options.initialDelayMs ?? INITIAL_GROUP_PROBE_DELAY_MS;
    while (true) {
        const hasMembers = await probe();
        if (hasMembers === false) return;
        await delay(probeDelayMs);
        probeDelayMs = Math.min(maxDelayMs, probeDelayMs * 2);
    }
}

export interface DrainProofIpcAdapter {
    send?: (message: unknown) => unknown;
    on(event: 'message', listener: (message: unknown) => void): void;
    once(event: 'disconnect', listener: () => void): void;
    off(event: 'message', listener: (message: unknown) => void): void;
    off(event: 'disconnect', listener: () => void): void;
}

export async function sendDrainProof(
    launchIdentity: string,
    options: { ipc?: DrainProofIpcAdapter; timeoutMs?: number } = {},
): Promise<void> {
    const ipc = options.ipc ?? process;
    const timeoutMs = options.timeoutMs ?? DRAIN_PROOF_ACK_TIMEOUT_MS;
    if (!ipc.send) throw new Error('supertask launcher: drain proof IPC unavailable');

    await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            ipc.off('message', onMessage);
            ipc.off('disconnect', onDisconnect);
            if (error) reject(error);
            else resolve();
        };
        const onMessage = (message: unknown) => {
            if (isMatchingDrainProofAck(message, launchIdentity)) finish();
        };
        const onDisconnect = () => finish(
            new Error('supertask launcher: drain proof IPC disconnected before acknowledgment'),
        );
        const timeout = setTimeout(() => finish(
            new Error('supertask launcher: drain proof acknowledgment timed out'),
        ), timeoutMs);

        ipc.on('message', onMessage);
        ipc.once('disconnect', onDisconnect);
        try {
            // Bun 1.1 can deliver IPC messages but does not reliably invoke
            // the Node-compatible process.send callback. A bound acknowledgment
            // proves delivery without depending on that callback.
            ipc.send!(drainProofForIdentity(launchIdentity));
        } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
        }
    });
}

function disconnectIpcSafely(): void {
    try {
        process.disconnect?.();
    } catch {}
}

async function main(): Promise<void> {
    const parsed = parseLauncherArgs(Bun.argv.slice(2));
    if (!parsed.ok || !parsed.executable) {
        console.error(parsed.error ?? 'supertask launcher: invalid arguments');
        process.exitCode = 127;
        disconnectIpcSafely();
        return;
    }
    const { launchIdentity, executable, args = [] } = parsed;

    let receivedSignal: NodeJS.Signals | null = null;
    let signalHandlersInstalled = false;
    const onTermSignal = () => {
        if (!receivedSignal) receivedSignal = 'SIGTERM';
    };
    const onIntSignal = () => {
        if (!receivedSignal) receivedSignal = 'SIGINT';
    };
    const installSignalHandlers = () => {
        if (signalHandlersInstalled) return;
        signalHandlersInstalled = true;
        process.on('SIGTERM', onTermSignal);
        process.on('SIGINT', onIntSignal);
    };

    if (!await waitForRelease(process.stdin, installSignalHandlers)) {
        // 握手失败（父进程退出或关闭管道）时显式退出：Bun 1.1.x 的 IPC 句柄会让事件循环常驻，
        // 仅设置 exitCode 会让未登记的 launcher 永久遗留。
        process.exit(125);
    }

    installSignalHandlers();
    let result: { code: number | null; signal: NodeJS.Signals | null };
    try {
        if (receivedSignal) {
            result = { code: null, signal: receivedSignal };
        } else {
            result = await new Promise((resolve) => {
                let child: ReturnType<typeof spawn>;
                try {
                    child = spawn(executable, args, {
                        stdio: ['ignore', 'pipe', 'pipe'],
                    });
                } catch (error) {
                    const message = error instanceof Error ? error.message : String(error);
                    console.error(`supertask launcher: ${message}`);
                    resolve({ code: 127, signal: null });
                    return;
                }
                child.stdout?.pipe(process.stdout, { end: false });
                child.stderr?.pipe(process.stderr, { end: false });
                child.once('error', (error) => {
                    console.error(`supertask launcher: ${error.message}`);
                    resolve({ code: 127, signal: null });
                });
                // 使用独立 pipe 转发输出；exit 只等 OpenCode 主进程结束，
                // 后续的进程组排空才是 guardian 退出的最终条件。
                child.once('exit', (code, signal) => resolve({ code, signal }));
            });
        }

        // 保持进程组长存活，直到仍属于该受管进程组的进程全部退出。
        // Watchdog 因而始终可以通过 launcher 命令验证进程组归属，避免 PID/PGID 复用误杀。
        await waitForProcessGroupDrain();
        if (launchIdentity) {
            // IPC 不传递给 OpenCode；只有持有该次随机身份的 guardian
            // 可在整个进程组排空后向 Worker 发出绑定证明。
            await sendDrainProof(launchIdentity);
        }
    } finally {
        process.off('SIGTERM', onTermSignal);
        process.off('SIGINT', onIntSignal);
    }

    if (result.signal) {
        // 先设置非零 exitCode 并断开 IPC：像 SIGPIPE 这类在 Bun 下默认 SIG_IGN 的信号，
        // process.kill(process.pid, signal) 不会终止自身，绝不能以 0（假成功）退出。
        process.exitCode = signalExitCode(result.signal);
        disconnectIpcSafely();
        try {
            process.kill(process.pid, result.signal);
            return;
        } catch {
            return;
        }
    }
    process.exitCode = result.code ?? 1;
    disconnectIpcSafely();
}

if (import.meta.main) await main();
