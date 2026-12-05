import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { spawn } from 'child_process';
import { join } from 'path';
import {
    drainProofAckForIdentity,
    isMatchingDrainProof,
    LAUNCH_IDENTITY_ARGUMENT,
} from '../src/core/launch-protocol';
import {
    hasOtherProcessGroupMembers,
    hasOtherProcessGroupMembersLinuxProc,
    parseLauncherArgs,
    runPsProbe,
    sendDrainProof,
    signalExitCode,
    waitForProcessGroupDrain,
    waitForRelease,
    type DrainProofIpcAdapter,
} from '../src/worker/launcher';

const LAUNCHER_PATH = join(process.cwd(), 'src/worker/launcher.ts');
const VALID_IDENTITY = 'gateway-1:launch:11111111-1111-4111-8111-111111111111';

describe('worker launcher 纯函数与可注入边界', () => {
    test('parseLauncherArgs 正确校验 launchIdentity 与 executable', () => {
        expect(parseLauncherArgs([])).toEqual({
            ok: false,
            launchIdentity: null,
            error: 'supertask launcher: missing OpenCode executable',
        });
        expect(parseLauncherArgs([LAUNCH_IDENTITY_ARGUMENT, 'not-a-valid-id', 'opencode'])).toEqual({
            ok: false,
            launchIdentity: null,
            error: 'supertask launcher: missing launch identity',
        });
        expect(parseLauncherArgs([LAUNCH_IDENTITY_ARGUMENT, VALID_IDENTITY])).toEqual({
            ok: false,
            launchIdentity: VALID_IDENTITY,
            error: 'supertask launcher: missing OpenCode executable',
        });
        expect(parseLauncherArgs([LAUNCH_IDENTITY_ARGUMENT, VALID_IDENTITY, 'opencode', 'run', '--format', 'json'])).toEqual({
            ok: true,
            launchIdentity: VALID_IDENTITY,
            executable: 'opencode',
            args: ['run', '--format', 'json'],
        });
        expect(parseLauncherArgs(['opencode', '--version'])).toEqual({
            ok: true,
            launchIdentity: null,
            executable: 'opencode',
            args: ['--version'],
        });
    });

    test('signalExitCode 为常见信号返回 128 + signo 且绝不为 0', () => {
        expect(signalExitCode('SIGPIPE')).toBeGreaterThan(128);
        expect(signalExitCode('SIGTERM')).toBeGreaterThan(128);
        expect(signalExitCode('SIGINT')).toBeGreaterThan(128);
    });

    test('waitForRelease 处理分片 START、错误口令、EOF 与流错误，并在放行时同步回调 onReleased', async () => {
        const okStream = new PassThrough();
        let releasedHookCalled = false;
        const okPromise = waitForRelease(okStream, () => {
            releasedHookCalled = true;
        });
        okStream.write('STA');
        expect(releasedHookCalled).toBe(false);
        okStream.write('RT\n');
        expect(await okPromise).toBe(true);
        expect(releasedHookCalled).toBe(true);

        const wrongStream = new PassThrough();
        const wrongPromise = waitForRelease(wrongStream);
        wrongStream.write('ABORT\n');
        expect(await wrongPromise).toBe(false);

        const eofStream = new PassThrough();
        const eofPromise = waitForRelease(eofStream);
        eofStream.end();
        expect(await eofPromise).toBe(false);

        const errStream = new PassThrough();
        const errPromise = waitForRelease(errStream);
        errStream.emit('error', new Error('broken pipe'));
        expect(await errPromise).toBe(false);
    });

    test('hasOtherProcessGroupMembersLinuxProc 校验 sawSelf、括号进程名、ENOENT 竞态重扫与 hidepid 兜底', () => {
        // 仅有自身且含非数字条目、异常 stat 与他用户 EACCES 条目 → false
        expect(hasOtherProcessGroupMembersLinuxProc({
            selfPid: 100,
            readProcDir: () => ['self', 'cpuinfo', '100', '101', '102', '103'],
            readProcStat: (pid) => {
                if (pid === '100') return '100 (bun) S 1 100 100 0';
                if (pid === '101') return '101 (other (proc)) S 1 999 999 0';
                if (pid === '102') return '102 malformed_without_paren';
                const err = new Error('EACCES') as NodeJS.ErrnoException;
                err.code = 'EACCES';
                throw err;
            },
        })).toBe(false);

        // 第一遍某进程退出抛出 ENOENT 且刚派生出同组新子进程，重扫必须捕获新子进程 → true
        let scanPass = 0;
        expect(hasOtherProcessGroupMembersLinuxProc({
            selfPid: 100,
            readProcDir: () => {
                scanPass += 1;
                return scanPass === 1 ? ['100', '103'] : ['100', '205'];
            },
            readProcStat: (pid) => {
                if (pid === '100') return '100 (bun) S 1 100 100 0';
                if (pid === '205') return '205 (forked-child) S 1 100 100 0';
                const err = new Error('ENOENT') as NodeJS.ErrnoException;
                err.code = 'ENOENT';
                throw err;
            },
        })).toBe(true);

        // 持续 ENOENT 无法稳定时必须 fail-closed 返回 null，不提前误判排空
        expect(hasOtherProcessGroupMembersLinuxProc({
            selfPid: 100,
            readProcDir: () => ['100', '103'],
            readProcStat: (pid) => {
                if (pid === '100') return '100 (bun) S 1 100 100 0';
                const err = new Error('ENOENT') as NodeJS.ErrnoException;
                err.code = 'ENOENT';
                throw err;
            },
        })).toBeNull();

        // 发现同 pgid 其他进程 → true
        expect(hasOtherProcessGroupMembersLinuxProc({
            selfPid: 100,
            readProcDir: () => ['100', '200'],
            readProcStat: (pid) => (pid === '100'
                ? '100 (bun) S 1 100 100 0'
                : '200 (child (worker)) S 100 100 100 0'),
        })).toBe(true);

        // hidepid=2 未看到自身 → null
        expect(hasOtherProcessGroupMembersLinuxProc({
            selfPid: 100,
            readProcDir: () => ['200'],
            readProcStat: () => '200 (other) S 1 999 999 0',
        })).toBeNull();

        // /proc 不可读 → null
        expect(hasOtherProcessGroupMembersLinuxProc({
            selfPid: 100,
            readProcDir: () => { throw new Error('EACCES'); },
        })).toBeNull();
    });

    test('hasOtherProcessGroupMembers 覆盖 Linux/macOS 与兜底 ps -axo 的 sawSelf 校验（Bug #2）', async () => {
        // Linux /proc 明确返回结果时不再调用 ps
        let psCalled = false;
        expect(await hasOtherProcessGroupMembers({
            platform: 'linux',
            selfPid: 500,
            linuxProcProbe: () => false,
            psProbe: async () => {
                psCalled = true;
                return null;
            },
        })).toBe(false);
        expect(psCalled).toBe(false);

        // macOS ps -g 看到自身与 inspectionPid，无其他成员 → false
        expect(await hasOtherProcessGroupMembers({
            platform: 'darwin',
            selfPid: 500,
            psProbe: async (args) => {
                expect(args).toEqual(['-g', '500', '-o', 'pid=']);
                return { output: ' 500\n 501\n', inspectionPid: 501 };
            },
        })).toBe(false);

        // macOS ps -g 看到其他成员 → true
        expect(await hasOtherProcessGroupMembers({
            platform: 'darwin',
            selfPid: 500,
            psProbe: async () => ({ output: '500\n501\n502\n', inspectionPid: 501 }),
        })).toBe(true);

        // 兜底 ps -axo 输出为空/不含自身（sawSelf=false）→ 必须返回 null 触发重试，严禁误判已排空
        expect(await hasOtherProcessGroupMembers({
            platform: 'linux',
            selfPid: 500,
            linuxProcProbe: () => null,
            psProbe: async (args) => {
                expect(args).toEqual(['-axo', 'pid=,pgid=']);
                return { output: '  999 999\n', inspectionPid: 998 };
            },
        })).toBeNull();

        // 兜底 ps -axo 看到自身且无其他同组进程 → false
        expect(await hasOtherProcessGroupMembers({
            platform: 'darwin',
            selfPid: 500,
            psProbe: async (args) => (args[0] === '-g'
                ? null
                : { output: ' 500 500\n 501 500\n 888 888\n', inspectionPid: 501 }),
        })).toBe(false);

        // 兜底 ps -axo 发现同组存活子进程 → true
        expect(await hasOtherProcessGroupMembers({
            platform: 'linux',
            selfPid: 500,
            linuxProcProbe: () => null,
            psProbe: async () => ({ output: ' 500 500\n 502 500\n', inspectionPid: 501 }),
        })).toBe(true);

        // 兜底 ps -axo 失败 → null
        expect(await hasOtherProcessGroupMembers({
            platform: 'linux',
            selfPid: 500,
            linuxProcProbe: () => null,
            psProbe: async () => null,
        })).toBeNull();
    });

    test('runPsProbe 覆盖正常执行、非零退出、超长输出、超时与 ENOENT', async () => {
        const ok = await runPsProbe(['-p', String(process.pid), '-o', 'pid=']);
        expect(ok).not.toBeNull();
        expect(ok!.output).toContain(String(process.pid));

        expect(await runPsProbe(['--invalid-flag-xyz'], { command: 'sh' })).toBeNull();
        expect(await runPsProbe([], { command: '/definitely/missing/ps-binary' })).toBeNull();

        const oversized = await runPsProbe(
            ['-e', 'process.stdout.write("x".repeat(2048))'],
            { command: process.execPath, maxOutputChars: 128 },
        );
        expect(oversized).toBeNull();

        const timedOut = await runPsProbe(
            ['-e', 'setTimeout(() => {}, 5000)'],
            { command: process.execPath, timeoutMs: 50 },
        );
        expect(timedOut).toBeNull();
    });

    test('waitForProcessGroupDrain 按指数退避重试直到 probe 返回 false', async () => {
        const results: Array<boolean | null> = [true, null, true, false];
        const delays: number[] = [];
        let index = 0;

        await waitForProcessGroupDrain({
            probe: async () => (index < results.length ? results[index++] : false),
            delay: async (ms) => { delays.push(ms); },
            initialDelayMs: 10,
            maxDelayMs: 25,
        });

        expect(delays).toEqual([10, 20, 25]);
    });

    test('sendDrainProof 覆盖匹配 ack、忽略错配消息、无 IPC、send 抛错、disconnect 与超时', async () => {
        const createAdapter = (sendImpl?: (msg: unknown) => void) => {
            const emitter = new EventEmitter();
            const sent: unknown[] = [];
            const adapter: DrainProofIpcAdapter & { emitter: EventEmitter; sent: unknown[] } = {
                emitter,
                sent,
                send: sendImpl
                    ? (msg) => { sent.push(msg); sendImpl(msg); }
                    : (msg) => { sent.push(msg); },
                on: (event, listener) => { emitter.on(event, listener); },
                once: (event, listener) => { emitter.once(event, listener); },
                off: (event, listener) => { emitter.off(event, listener); },
            };
            return adapter;
        };

        // 正常收到错配消息后再收到匹配 ack
        const happy = createAdapter((msg) => {
            expect(isMatchingDrainProof(msg, VALID_IDENTITY)).toBe(true);
            queueMicrotask(() => {
                happy.emitter.emit('message', { type: 'wrong' });
                happy.emitter.emit('message', drainProofAckForIdentity('gateway-1:launch:22222222-2222-4222-8222-222222222222'));
                happy.emitter.emit('message', drainProofAckForIdentity(VALID_IDENTITY));
            });
        });
        await sendDrainProof(VALID_IDENTITY, { ipc: happy, timeoutMs: 500 });
        expect(happy.sent).toHaveLength(1);

        // IPC 不可用
        const noSend = createAdapter();
        noSend.send = undefined;
        await expect(sendDrainProof(VALID_IDENTITY, { ipc: noSend, timeoutMs: 100 }))
            .rejects.toThrow('IPC unavailable');

        // send 同步抛错
        const throwing = createAdapter(() => { throw new Error('EPIPE'); });
        await expect(sendDrainProof(VALID_IDENTITY, { ipc: throwing, timeoutMs: 100 }))
            .rejects.toThrow('EPIPE');

        // 提前 disconnect
        const disconnected = createAdapter(() => {
            queueMicrotask(() => disconnected.emitter.emit('disconnect'));
        });
        await expect(sendDrainProof(VALID_IDENTITY, { ipc: disconnected, timeoutMs: 500 }))
            .rejects.toThrow('disconnected before acknowledgment');

        // 超时
        const timedOut = createAdapter();
        await expect(sendDrainProof(VALID_IDENTITY, { ipc: timedOut, timeoutMs: 30 }))
            .rejects.toThrow('timed out');
    });
});

describe('worker launcher 真子进程故障注入', () => {
    test('子进程死于被忽略的 SIGPIPE 时绝不以退出码 0 假成功（Bug #1）', async () => {
        const child = spawn(
            process.execPath,
            [LAUNCHER_PATH, LAUNCH_IDENTITY_ARGUMENT, VALID_IDENTITY, 'sh', '-c', 'kill -PIPE $$'],
            {
                detached: true,
                stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            },
        );
        let proofReceived = false;
        child.on('message', (message) => {
            if (isMatchingDrainProof(message, VALID_IDENTITY)) {
                proofReceived = true;
                child.send?.(drainProofAckForIdentity(VALID_IDENTITY));
            }
        });
        child.stdin!.end('START\n');

        const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
            child.once('close', (code, signal) => resolve({ code, signal }));
        });

        expect(proofReceived).toBe(true);
        expect(result.code === 0 && result.signal === null).toBe(false);
        if (result.signal === null) {
            expect(result.code).toBe(signalExitCode('SIGPIPE'));
        } else {
            expect(result.signal).toBe('SIGPIPE');
        }
    });

    test('缺少 executable 或非法 identity 退出 127，stdin 提前 EOF 退出 125', async () => {
        const missingExe = spawn(process.execPath, [LAUNCHER_PATH], {
            stdio: ['pipe', 'ignore', 'pipe'],
        });
        const missingCode = await new Promise<number | null>((resolve) => {
            missingExe.once('close', resolve);
        });
        expect(missingCode).toBe(127);

        const badId = spawn(process.execPath, [LAUNCHER_PATH, LAUNCH_IDENTITY_ARGUMENT, 'bad', 'echo', 'hi'], {
            stdio: ['pipe', 'ignore', 'pipe'],
        });
        const badIdCode = await new Promise<number | null>((resolve) => {
            badId.once('close', resolve);
        });
        expect(badIdCode).toBe(127);

        const eofChild = spawn(process.execPath, [LAUNCHER_PATH, 'echo', 'hi'], {
            stdio: ['pipe', 'ignore', 'ignore'],
        });
        eofChild.stdin!.end();
        const eofCode = await new Promise<number | null>((resolve) => {
            eofChild.once('close', resolve);
        });
        expect(eofCode).toBe(125);
    });

    test('executable 不存在时走完 drain proof 并以 127 退出', async () => {
        const child = spawn(
            process.execPath,
            [LAUNCHER_PATH, LAUNCH_IDENTITY_ARGUMENT, VALID_IDENTITY, '/definitely/missing/opencode-bin'],
            {
                detached: true,
                stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
            },
        );
        let proofReceived = false;
        child.on('message', (message) => {
            if (isMatchingDrainProof(message, VALID_IDENTITY)) {
                proofReceived = true;
                child.send?.(drainProofAckForIdentity(VALID_IDENTITY));
            }
        });
        child.stdin!.end('START\n');

        const code = await new Promise<number | null>((resolve) => {
            child.once('close', (exitCode) => resolve(exitCode));
        });
        expect(proofReceived).toBe(true);
        expect(code).toBe(127);
    });
});
