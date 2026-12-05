import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setupTestDb } from './helpers/mock-db';
import { dashboardApp } from '../src/web/index';
import { TaskService } from '../src/core/services/task.service';
import { TaskRunService } from '../src/core/services/task-run.service';
import { TaskTemplateService } from '../src/core/services/task-template.service';
import { cloneTaskFromTemplate, triggerTaskFromTemplate } from '../src/gateway/scheduler/job-templates';
import { initializeGatewayHealth, resetGatewayHealth } from '../src/gateway/health';
import { buildTaskWebhookPayload, dispatchTaskWebhook, signWebhookPayload } from '../src/gateway/webhook';
import { OpenCodeServerRunner } from '../src/worker/runners/opencode-server';
import { WorkerEngine } from '../src/worker/index';
import { checkHeartbeats } from '../src/gateway/watchdog/heartbeat';
import { HTTP_RUNNER_LAUNCH_PROTOCOL } from '../src/core/launch-protocol';
import type { AgentRunner } from '../src/worker/runners/types';
import type { GatewayConfig } from '../src/gateway/config';
import { normalizeTaskMetadata, parseTaskMetadata } from '../src/core/metadata';

describe('SuperTask 0.3.0 平台契约与扩展能力', () => {
    const savedToken = process.env.SUPERTASK_API_TOKEN;
    let tempRoot = '';
    let wsA = '';
    let wsB = '';

    beforeEach(() => {
        setupTestDb();
        resetGatewayHealth();
        delete process.env.SUPERTASK_API_TOKEN;
        tempRoot = mkdtempSync(join(tmpdir(), 'supertask-contract-'));
        wsA = join(tempRoot, 'ws-a');
        wsB = join(tempRoot, 'ws-b');
        mkdirSync(wsA, { recursive: true });
        mkdirSync(wsB, { recursive: true });
    });

    afterEach(() => {
        if (savedToken === undefined) delete process.env.SUPERTASK_API_TOKEN;
        else process.env.SUPERTASK_API_TOKEN = savedToken;
        resetGatewayHealth();
        if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    });

    test('metadata 校验与模板触发继承', async () => {
        expect(normalizeTaskMetadata({ ownerUserId: 'u_1', appId: 'daily-sales' })).toBe(
            '{"ownerUserId":"u_1","appId":"daily-sales"}',
        );
        expect(() => normalizeTaskMetadata('not-json')).toThrow();
        expect(() => normalizeTaskMetadata([1, 2, 3])).toThrow();
        expect(() => normalizeTaskMetadata({ big: 'x'.repeat(20_000) })).toThrow();

        const tmpl = await TaskTemplateService.create({
            name: '每日销售汇总',
            agent: 'sales-daily',
            prompt: '生成今日门店销售汇总',
            cwd: wsA,
            scheduleType: 'cron',
            cronExpr: '0 8 * * *',
            metadata: JSON.stringify({ ownerUserId: 'u_admin_1', appId: 'sales-board' }),
        });
        expect(parseTaskMetadata(tmpl.metadata)).toEqual({ ownerUserId: 'u_admin_1', appId: 'sales-board' });

        const scheduledTask = await cloneTaskFromTemplate(tmpl.id);
        expect(scheduledTask).not.toBeNull();
        expect(parseTaskMetadata(scheduledTask!.metadata)).toEqual({ ownerUserId: 'u_admin_1', appId: 'sales-board' });

        const manualTask = await triggerTaskFromTemplate(tmpl.id);
        expect(manualTask).not.toBeNull();
        expect(parseTaskMetadata(manualTask!.metadata)).toEqual({ ownerUserId: 'u_admin_1', appId: 'sales-board' });
    });

    test('SUPERTASK_API_TOKEN 开启后保护 /api/* 而 /health 保持公开并透出 maxConcurrency', async () => {
        initializeGatewayHealth({
            workerMaxConcurrency: 4,
            workerPollIntervalMs: 1000,
            schedulerEnabled: true,
            schedulerCheckIntervalMs: 1000,
            watchdogCheckIntervalMs: 60_000,
            watchdogCleanupIntervalMs: 86_400_000,
        });
        process.env.SUPERTASK_API_TOKEN = 'secret-platform-token-01';

        const healthResp = await dashboardApp.request('http://127.0.0.1:4680/health');
        const healthBody = await healthResp.json() as { maxConcurrency: number };
        expect(healthBody.maxConcurrency).toBe(4);

        const unauthResp = await dashboardApp.request('http://127.0.0.1:4680/api/templates');
        expect(unauthResp.status).toBe(401);

        const wrongResp = await dashboardApp.request('http://127.0.0.1:4680/api/templates', {
            headers: { Authorization: 'Bearer wrong-token' },
        });
        expect(wrongResp.status).toBe(401);

        const okResp = await dashboardApp.request('http://127.0.0.1:4680/api/templates', {
            headers: { Authorization: 'Bearer secret-platform-token-01' },
        });
        expect(okResp.status).toBe(200);
    });

    test('GET /api/templates、/api/stats 与 /api/runs/by-session/:sessionId 按 cwd 精准隔离', async () => {

        await TaskTemplateService.create({
            name: '才莱早报',
            agent: 'sales-daily',
            prompt: '生成才莱早报',
            cwd: wsA,
            scheduleType: 'cron',
            cronExpr: '0 7 * * *',
            metadata: JSON.stringify({ ownerUserId: 'u_cailai' }),
        });
        await TaskTemplateService.create({
            name: '骏丰巡检',
            agent: 'jf-check',
            prompt: '巡检订单风险',
            cwd: wsB,
            scheduleType: 'cron',
            cronExpr: '0 9 * * *',
            metadata: JSON.stringify({ ownerUserId: 'u_junfeng' }),
        });

        const listA = await (await dashboardApp.request(
            `http://127.0.0.1:4680/api/templates?cwd=${encodeURIComponent(wsA)}`,
        )).json() as { templates: Array<{ name: string }> };
        expect(listA.templates.map((t) => t.name)).toEqual(['才莱早报']);

        const taskA = await TaskService.add({
            name: '才莱临时汇总',
            agent: 'sales-daily',
            prompt: '立即汇总',
            cwd: wsA,
            metadata: JSON.stringify({ ownerUserId: 'u_cailai' }),
        });
        const runA = await TaskRunService.create({
            taskId: taskA.id,
            status: 'running',
            sessionId: 'ses_cailai_run_001',
        });

        const statsA = await (await dashboardApp.request(
            `http://127.0.0.1:4680/api/stats?cwd=${encodeURIComponent(wsA)}`,
        )).json() as { total: number; running: number; peakConcurrency: number };
        expect(statsA.total).toBe(1);
        expect(statsA.running).toBe(1);
        expect(statsA.peakConcurrency).toBe(1);

        const lookupResp = await dashboardApp.request(
            'http://127.0.0.1:4680/api/runs/by-session/ses_cailai_run_001',
        );
        expect(lookupResp.status).toBe(200);
        const lookup = await lookupResp.json() as {
            runId: number;
            taskId: number;
            cwd: string;
            metadata: Record<string, unknown> | null;
        };
        expect(lookup.runId).toBe(runA.id);
        expect(lookup.taskId).toBe(taskA.id);
        expect(lookup.cwd).toBe(wsA);
        expect(lookup.metadata).toEqual({ ownerUserId: 'u_cailai' });
    });

    test('Webhook 回调附带 HMAC-SHA256 签名并自动提取文本摘要', async () => {
        const task = await TaskService.add({
            name: '蕉下业绩推送',
            agent: 'beneunder-daily',
            prompt: '推送今日蕉下业绩',
            cwd: wsA,
            metadata: JSON.stringify({ ownerUserId: 'u_owner_1' }),
        });
        const rawLog = [
            JSON.stringify({ type: 'text', part: { text: '蕉下昨日成交 128,400 元，达成率 104%。' } }),
        ].join('\n');
        const payload = buildTaskWebhookPayload(
            'task.done',
            { ...task, status: 'done', startedAt: new Date(1000), finishedAt: new Date(6000), resultLog: rawLog },
            { id: 12, sessionId: 'ses_123', status: 'done' },
        );

        let capturedHeaders: Record<string, string> = {};
        let capturedBody = '';
        const ok = await dispatchTaskWebhook(payload, {
            url: 'http://127.0.0.1:3001/internal/supertask-webhook',
            secret: 'wh-secret-xyz',
            fetchImpl: async (_input, init) => {
                capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
                capturedBody = String(init?.body ?? '');
                return new Response(JSON.stringify({ success: true }), { status: 200 });
            },
        });
        expect(ok).toBe(true);
        expect(capturedHeaders['x-supertask-event']).toBe('task.done');
        const ts = Number(capturedHeaders['x-supertask-timestamp']);
        expect(capturedHeaders['x-supertask-signature']).toBe(
            signWebhookPayload('wh-secret-xyz', ts, capturedBody),
        );
        const parsed = JSON.parse(capturedBody) as { outputSummary: string; task: { metadata: { ownerUserId: string } } };
        expect(parsed.outputSummary).toContain('蕉下昨日成交 128,400 元');
        expect(parsed.task.metadata.ownerUserId).toBe('u_owner_1');
    });

    test('OpenCodeServerRunner 遵循真实 2.x 协议（建会话/切模型/SSE/拦截非交互权限/interrupt）', async () => {
        const task = await TaskService.add({
            name: '常驻运行时测试',
            agent: 'build',
            prompt: '汇报状态',
            cwd: wsA,
        });
        const seenSessions: string[] = [];
        const chunks: string[] = [];
        const calls: string[] = [];

        const makeSseStream = (events: Array<Record<string, unknown>>) => new ReadableStream<Uint8Array>({
            start(controller) {
                const enc = new TextEncoder();
                for (const ev of events) {
                    controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
                }
                controller.close();
            },
        });

        const makeMockFetch = (sseEvents: Array<Record<string, unknown>>) => (async (input: string | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            calls.push(`${init?.method || 'GET'} ${url.pathname}`);
            if (url.pathname === '/api/agent') {
                return new Response(JSON.stringify({
                    data: [{ id: 'build', mode: 'primary', hidden: false, model: { providerID: 'zhipuai-coding-plan', id: 'glm-5.4' } }],
                }), { status: 200 });
            }
            if (url.pathname === '/api/session' && init?.method === 'POST') {
                return new Response(JSON.stringify({ data: { id: 'ses_srv_001' } }), { status: 200 });
            }
            if (url.pathname === '/api/session/ses_srv_001' && init?.method === 'PATCH') {
                return new Response(null, { status: 204 });
            }
            if (url.pathname === '/api/session/ses_srv_001/model' && init?.method === 'POST') {
                return new Response(null, { status: 204 });
            }
            if (url.pathname === '/api/event') {
                return new Response(makeSseStream(sseEvents), {
                    status: 200,
                    headers: { 'content-type': 'text/event-stream' },
                });
            }
            if (url.pathname === '/api/session/ses_srv_001/prompt' && init?.method === 'POST') {
                return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { status: 200 });
            }
            if (url.pathname === '/api/session/ses_srv_001/interrupt' && init?.method === 'POST') {
                return new Response(JSON.stringify({ interrupted: true }), { status: 200 });
            }
            return new Response('not found', { status: 404 });
        }) as typeof fetch;

        // 1) 正常执行完成
        const runner = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'test-password',
            fetchImpl: makeMockFetch([
                { type: 'server.connected', data: {} },
                { type: 'session.text.delta', data: { sessionID: 'ses_srv_001', delta: '常驻运行时执行完成' } },
                { type: 'session.execution.succeeded', data: { sessionID: 'ses_srv_001' } },
            ]),
        });
        const res = await runner.execute({
            task,
            runId: 1,
            cwd: wsA,
            agent: 'build',
            model: null,
            variant: null,
            prompt: '汇报状态',
            title: '常驻运行时测试',
            metadata: { appId: 'ops' },
            signal: new AbortController().signal,
            onSessionId: (sid) => seenSessions.push(sid),
            onOutputChunk: (chunk) => chunks.push(chunk),
        });
        expect(res).toEqual({ ok: true, sessionId: 'ses_srv_001' });
        expect(seenSessions).toEqual(['ses_srv_001']);
        expect(chunks.join('')).toContain('常驻运行时执行完成');
        expect(calls).toContain('POST /api/session/ses_srv_001/model');
        expect(calls).toContain('POST /api/session/ses_srv_001/prompt');

        // 2) 非交互权限请求立即拦截并调用 /interrupt
        calls.length = 0;
        const blockedChunks: string[] = [];
        const runnerBlocked = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'test-password',
            fetchImpl: makeMockFetch([
                { type: 'permission.asked', data: { sessionID: 'ses_srv_001' } },
            ]),
        });
        const resBlocked = await runnerBlocked.execute({
            task,
            runId: 2,
            cwd: wsA,
            agent: 'build',
            model: 'zhipuai-coding-plan/glm-5.4',
            variant: null,
            prompt: '执行受限操作',
            title: '权限拦截测试',
            metadata: null,
            signal: new AbortController().signal,
            onSessionId: () => undefined,
            onOutputChunk: (chunk) => blockedChunks.push(chunk),
        });
        expect(resBlocked.ok).toBe(false);
        expect(resBlocked.errorMessage).toContain('人工批准');
        expect(blockedChunks.join('')).toContain('InteractionRequired');
        expect(calls).toContain('POST /api/session/ses_srv_001/interrupt');

        // 3) 子代理权限请求拦截 + CRLF SSE 帧解析
        calls.length = 0;
        const makeCrlfFetch = (events: Array<Record<string, unknown>>) => (async (input: string | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            calls.push(`${init?.method || 'GET'} ${url.pathname}`);
            if (url.pathname === '/api/event') {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        const enc = new TextEncoder();
                        for (const ev of events) {
                            controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\r\n\r\n`));
                        }
                        controller.close();
                    },
                });
                return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            if (url.pathname.endsWith('/interrupt') && init?.method === 'POST') {
                return new Response(JSON.stringify({ interrupted: true }), { status: 200 });
            }
            return makeMockFetch([])(input, init);
        }) as typeof fetch;

        const runnerSubagent = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'test-password',
            fetchImpl: makeCrlfFetch([
                { type: 'session.created', data: { id: 'ses_child_001', parentID: 'ses_srv_001' } },
                { type: 'permission.asked', data: { sessionID: 'ses_child_001' } },
            ]),
        });
        const resSubagent = await runnerSubagent.execute({
            task,
            runId: 3,
            cwd: wsA,
            agent: 'build',
            model: null,
            variant: null,
            prompt: '派发子代理',
            title: '子代理权限拦截测试',
            metadata: null,
            signal: new AbortController().signal,
            onSessionId: () => undefined,
            onOutputChunk: () => undefined,
        });
        expect(resSubagent.ok).toBe(false);
        expect(resSubagent.errorMessage).toContain('人工批准');
        expect(calls).toContain('POST /api/session/ses_child_001/interrupt');
        expect(calls).toContain('POST /api/session/ses_srv_001/interrupt');

        // 4) 非回环明文 HTTP 拒绝 & 显式非法模型格式拒绝
        const insecureRunner = new OpenCodeServerRunner({
            baseUrl: 'http://192.168.1.10:5001',
            password: 'test-password',
            fetchImpl: makeMockFetch([]),
        });
        const resInsecure = await insecureRunner.execute({
            task,
            runId: 4,
            cwd: wsA,
            agent: 'build',
            model: null,
            variant: null,
            prompt: 'test',
            title: '安全校验',
            metadata: null,
            signal: new AbortController().signal,
            onSessionId: () => undefined,
            onOutputChunk: () => undefined,
        });
        expect(resInsecure.ok).toBe(false);
        expect(resInsecure.errorMessage).toContain('安全限制');

        const resBadModel = await runner.execute({
            task,
            runId: 5,
            cwd: wsA,
            agent: 'build',
            model: 'invalid-model-no-slash',
            variant: null,
            prompt: 'test',
            title: '模型格式校验',
            metadata: null,
            signal: new AbortController().signal,
            onSessionId: () => undefined,
            onOutputChunk: () => undefined,
        });
        expect(resBadModel.ok).toBe(false);
        expect(resBadModel.errorMessage).toContain('无效的模型格式');

        // 5) Watchdog 恢复已退出 Gateway 的 runner:opencode-server 遗留 run
        const staleTask = await TaskService.add({
            name: 'Watchdog 恢复 HTTP Runner 遗留 run',
            agent: 'build',
            prompt: '恢复测试',
            cwd: wsA,
            maxRetries: 1,
        });
        await TaskService.start(staleTask.id);
        await TaskRunService.create({
            taskId: staleTask.id,
            status: 'running',
            workerPid: 99999999,
            lockedAt: Date.now() - 120_000,
            heartbeatAt: Date.now() - 120_000,
            lockedBy: 'gateway-99999999:launch:test',
            launchProtocol: HTTP_RUNNER_LAUNCH_PROTOCOL,
        });
        const hbResult = await checkHeartbeats(10_000);
        expect(hbResult.recoveredRuns).toBeGreaterThanOrEqual(1);
        expect(hbResult.quarantinedRuns).toBe(0);
    });

    test('WorkerEngine 接入自定义 AgentRunner：完成态落库与取消信号透传', async () => {
        const testCfg: GatewayConfig = {
            configVersion: 2,
            worker: {
                maxConcurrency: 1,
                pollIntervalMs: 30,
                heartbeatIntervalMs: 60_000,
                taskTimeoutMs: 30_000,
                shutdownGracePeriodMs: 1_000,
            },
            scheduler: { enabled: false, checkIntervalMs: 1_000 },
            watchdog: { heartbeatTimeoutMs: 60_000, checkIntervalMs: 60_000, cleanupIntervalMs: 86_400_000, retentionDays: 30 },
            dashboard: { enabled: false, port: 4680 },
        };
        const waitForStatus = async (taskId: number, expected: string, timeoutMs = 4000) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const t = await TaskService.getById(taskId);
                if (t?.status === expected) return t;
                await new Promise((r) => setTimeout(r, 25));
            }
            return TaskService.getById(taskId);
        };

        // 1) 成功路径
        const okRunner: AgentRunner = {
            name: 'opencode-server',
            async execute(ctx) {
                ctx.onSessionId('ses_worker_ok');
                ctx.onOutputChunk(`${JSON.stringify({ type: 'text', part: { text: '巡检完成：一切正常' } })}\n`);
                return { ok: true, sessionId: 'ses_worker_ok' };
            },
        };
        const workerOk = new WorkerEngine(testCfg, { runner: okRunner });
        const t1 = await TaskService.add({
            name: 'Runner 集成成功测试',
            agent: 'build',
            prompt: '执行检查',
            cwd: wsA,
        });
        workerOk.start();
        try {
            const doneTask = await waitForStatus(t1.id, 'done');
            expect(doneTask?.status).toBe('done');
            expect(doneTask?.resultLog).toContain('巡检完成：一切正常');
            const runs = await TaskRunService.listByTaskId(t1.id);
            expect(runs[0]?.sessionId).toBe('ses_worker_ok');
            expect(runs[0]?.status).toBe('done');
        } finally {
            await workerOk.stop();
        }

        // 2) 取消路径：TaskService.cancel + wake 应触发 runner AbortSignal
        let aborted = false;
        let startedResolve: (() => void) | null = null;
        const started = new Promise<void>((resolve) => { startedResolve = resolve; });
        const slowRunner: AgentRunner = {
            name: 'opencode-server',
            async execute(ctx) {
                ctx.onSessionId('ses_worker_cancel');
                startedResolve?.();
                return new Promise((resolve) => {
                    ctx.signal.addEventListener('abort', () => {
                        aborted = true;
                        resolve({ ok: false, sessionId: 'ses_worker_cancel', errorMessage: '已取消' });
                    }, { once: true });
                });
            },
        };
        const workerCancel = new WorkerEngine(testCfg, { runner: slowRunner });
        const t2 = await TaskService.add({
            name: 'Runner 集成取消测试',
            agent: 'build',
            prompt: '长时间任务',
            cwd: wsA,
        });
        workerCancel.start();
        try {
            await started;
            await TaskService.cancel(t2.id);
            workerCancel.wake('test-cancel');
            const deadline = Date.now() + 4000;
            while (!aborted && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 25));
            }
            const cancelled = await waitForStatus(t2.id, 'cancelled');
            expect(aborted).toBe(true);
            expect(cancelled?.status).toBe('cancelled');
        } finally {
            await workerCancel.stop();
        }
    });
});
