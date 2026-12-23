import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { setupTestDb } from './helpers/mock-db';
import { dashboardApp } from '../src/web/index';
import { TaskService } from '../src/core/services/task.service';
import { TaskRunService } from '../src/core/services/task-run.service';
import { TaskTemplateService } from '../src/core/services/task-template.service';
import { cloneTaskFromTemplate, triggerTaskFromTemplate } from '../src/gateway/scheduler/job-templates';
import { initializeGatewayHealth, resetGatewayHealth } from '../src/gateway/health';
import { gatewayEvents } from '../src/gateway/events';
import {
    buildTaskWebhookPayload,
    dispatchTaskWebhook,
    drainPendingWebhooks,
    extractOutputSummary,
    signWebhookPayload,
} from '../src/gateway/webhook';
import { OpenCodeServerRunner, resolveOpenCodeServerPassword } from '../src/worker/runners/opencode-server';
import { WorkerEngine } from '../src/worker/index';
import { checkHeartbeats } from '../src/gateway/watchdog/heartbeat';
import { HTTP_RUNNER_LAUNCH_PROTOCOL } from '../src/core/launch-protocol';
import { sanitizedChildEnv } from '../src/core/env-sanitize';
import { refreshGatewayExecutionEnvironment } from '../src/daemon/pm2-cli';
import { wakeGateway } from '../src/cli/gateway-wake';
import { tryFollowViaSse } from '../src/cli/logs';
import { getSqlite } from '../src/core/db';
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

    test('OpenCodeServerRunner 等待异步子代理家族与收件箱唤醒全部收工再标记完成（兼容 2.x data.sessionID）', async () => {
        const task = await TaskService.add({
            name: '知识入库三棒异步流',
            agent: 'turn',
            prompt: '执行知识入库并沉淀',
            cwd: wsA,
            batchId: 'nas-kb:历史报价-零部件业务部',
        });

        const enc = new TextEncoder();
        const timeline: string[] = [];
        const chunks: string[] = [];
        const interruptedPaths: string[] = [];

        // 1) 三棒异步子代理（root -> write -> inbox -> root -> kb-qa -> inbox -> root 汇总），SSE 保持长连接
        const makeTimedSseFetch = (
            schedule: (push: (ev: Record<string, unknown>) => void) => void,
        ) => (async (input: string | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (url.pathname === '/api/agent') {
                return new Response(JSON.stringify({
                    data: [{ id: 'turn', mode: 'primary', hidden: false, model: { providerID: 'zhipuai-coding-plan', id: 'glm-5.4' } }],
                }), { status: 200 });
            }
            if (url.pathname === '/api/session' && init?.method === 'POST') {
                return new Response(JSON.stringify({ data: { id: 'ses_root_async' } }), { status: 200 });
            }
            if (url.pathname === '/api/session/ses_root_async' && init?.method === 'PATCH') {
                return new Response(null, { status: 204 });
            }
            if (url.pathname === '/api/session/ses_root_async/model' && init?.method === 'POST') {
                return new Response(null, { status: 204 });
            }
            if (url.pathname === '/api/session/ses_root_async/prompt' && init?.method === 'POST') {
                return new Response(JSON.stringify({ data: { id: 'msg_1' } }), { status: 200 });
            }
            if (url.pathname.endsWith('/interrupt') && init?.method === 'POST') {
                interruptedPaths.push(url.pathname);
                return new Response(JSON.stringify({ interrupted: true }), { status: 200 });
            }
            if (url.pathname === '/api/event') {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        const push = (ev: Record<string, unknown>) => {
                            if (init?.signal?.aborted) return;
                            try {
                                controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
                            } catch { /* stream closed */ }
                        };
                        init?.signal?.addEventListener('abort', () => {
                            try { controller.error(new DOMException('Aborted', 'AbortError')); } catch { /* ignore */ }
                        }, { once: true });
                        schedule(push);
                    },
                });
                return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
            }
            return new Response('not found', { status: 404 });
        }) as typeof fetch;

        const runner = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'test-password',
            childSettleGraceMs: 80,
            fetchImpl: makeTimedSseFetch((push) => {
                setTimeout(() => {
                    push({ type: 'session.execution.started', data: { sessionID: 'ses_root_async' } });
                    push({ type: 'session.text.delta', data: { sessionID: 'ses_root_async', delta: '底稿已落盘，派单 write。\n' } });
                    // OpenCode 2.x 真实格式：新子会话 ID 在 data.sessionID
                    push({ type: 'session.created', data: { sessionID: 'ses_child_write', parentID: 'ses_root_async' } });
                    push({ type: 'session.execution.started', data: { sessionID: 'ses_child_write' } });
                    // 根会话先结束，此时 write 仍在运行，绝对不能提前完成
                    push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root_async' } });
                    timeline.push('root_first_done');
                }, 10);

                setTimeout(() => {
                    timeline.push('write_done');
                    push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_child_write' } });
                    push({ type: 'session.inbox.enqueued', data: { sessionID: 'ses_root_async', inboxID: 'inb_1' } });
                }, 40);

                setTimeout(() => {
                    push({ type: 'session.inbox.delivered', data: { sessionID: 'ses_root_async', inboxID: 'inb_1' } });
                    push({ type: 'session.execution.started', data: { sessionID: 'ses_root_async' } });
                    push({ type: 'session.created', data: { sessionID: 'ses_child_qa', parentID: 'ses_root_async' } });
                    push({ type: 'session.execution.started', data: { sessionID: 'ses_child_qa' } });
                    push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root_async' } });
                    timeline.push('qa_started');
                }, 70);

                setTimeout(() => {
                    timeline.push('qa_done');
                    push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_child_qa' } });
                    push({ type: 'session.inbox.enqueued', data: { sessionID: 'ses_root_async', inboxID: 'inb_2' } });
                    push({ type: 'session.inbox.delivered', data: { sessionID: 'ses_root_async', inboxID: 'inb_2' } });
                    push({ type: 'session.execution.started', data: { sessionID: 'ses_root_async' } });
                    push({ type: 'session.text.delta', data: { sessionID: 'ses_root_async', delta: '全流程沉淀与质检通过。\n' } });
                    push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root_async' } });
                    timeline.push('root_final_done');
                }, 110);
            }),
        });

        const res = await runner.execute({
            task,
            runId: 101,
            cwd: wsA,
            agent: 'turn',
            model: null,
            variant: null,
            prompt: '执行知识入库并沉淀',
            title: '知识入库三棒异步流',
            metadata: null,
            signal: new AbortController().signal,
            onSessionId: () => undefined,
            onOutputChunk: (chunk) => chunks.push(chunk),
        });
        expect(res).toEqual({ ok: true, sessionId: 'ses_root_async' });
        expect(timeline).toEqual(['root_first_done', 'write_done', 'qa_started', 'qa_done', 'root_final_done']);
        expect(chunks.join('')).toContain('底稿已落盘');
        expect(chunks.join('')).toContain('全流程沉淀与质检通过');
        expect(interruptedPaths).toEqual([]);

        // 2) 子代理仍在运行时收到外部取消信号 → 同时中断根会话与子会话
        const abortCtrl = new AbortController();
        const runnerAbort = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'test-password',
            childSettleGraceMs: 80,
            fetchImpl: makeTimedSseFetch((push) => {
                setTimeout(() => {
                    push({ type: 'session.created', data: { sessionID: 'ses_child_running', parentID: 'ses_root_async' } });
                    push({ type: 'session.execution.started', data: { sessionID: 'ses_child_running' } });
                    push({ type: 'session.execution.succeeded', data: { sessionID: 'ses_root_async' } });
                }, 10);
                setTimeout(() => {
                    abortCtrl.abort();
                }, 40);
            }),
        });
        const resAbort = await runnerAbort.execute({
            task,
            runId: 102,
            cwd: wsA,
            agent: 'turn',
            model: null,
            variant: null,
            prompt: '取消测试',
            title: '子代理取消测试',
            metadata: null,
            signal: abortCtrl.signal,
            onSessionId: () => undefined,
            onOutputChunk: () => undefined,
        });
        expect(resAbort.ok).toBe(false);
        expect(resAbort.errorMessage).toContain('已取消');
        expect(interruptedPaths).toContain('/api/session/ses_root_async/interrupt');
        expect(interruptedPaths).toContain('/api/session/ses_child_running/interrupt');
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

    test('SUPERTASK_API_TOKEN 同步保护 SSR 页面并保持 /health 与 /assets/* 公开', async () => {
        process.env.SUPERTASK_API_TOKEN = 'secret-ssr-token-01';

        for (const path of ['/', '/templates', '/runs', '/system']) {
            const unauth = await dashboardApp.request(`http://127.0.0.1:4680${path}`);
            expect(unauth.status).toBe(401);
            expect(unauth.headers.get('www-authenticate')).toBe('Bearer');

            const authed = await dashboardApp.request(`http://127.0.0.1:4680${path}`, {
                headers: { Authorization: 'Bearer secret-ssr-token-01' },
            });
            expect(authed.status).toBe(200);
        }

        const cssResp = await dashboardApp.request('http://127.0.0.1:4680/assets/app.css');
        expect(cssResp.status).toBe(200);
        const healthResp = await dashboardApp.request('http://127.0.0.1:4680/health');
        expect([200, 503]).toContain(healthResp.status);
    });

    test('GET /api/events?cwd= 严格 fail-closed 隔离跨项目事件与模板事件', async () => {
        const controller = new AbortController();
        const resp = await dashboardApp.request(
            `http://127.0.0.1:4680/api/events?cwd=${encodeURIComponent(wsA)}`,
            { signal: controller.signal },
        );
        expect(resp.status).toBe(200);
        const reader = resp.body!.getReader();
        const decoder = new TextDecoder();

        // 跳过初始 connected 帧
        await reader.read();

        // 不应穿透到 wsA 的事件：wsB 任务、wsB 模板、缺失 cwd 的事件
        gatewayEvents.emitTaskChanged({ taskId: 101, cwd: wsB, status: 'pending', reason: 'created' });
        gatewayEvents.emitTemplateChanged({ templateId: 201, cwd: wsB, reason: 'created' });
        gatewayEvents.emitTaskChanged({ taskId: 102, reason: 'orphan-no-cwd' });
        gatewayEvents.emitTemplateChanged({ templateId: 202, reason: 'orphan-no-cwd' });

        // 应当送达 wsA 的事件：wsA 模板、health:changed、显式 broadcast；以及确认 batch 取消 wsA+wsB 时 wsA 收不到 wsB 路径/ID
        const batchTaskA = await TaskService.add({ name: '批量A', agent: 'build', prompt: 'a', cwd: wsA });
        const batchTaskB = await TaskService.add({ name: '批量B', agent: 'build', prompt: 'b', cwd: wsB });
        gatewayEvents.emitTemplateChanged({ templateId: 301, cwd: wsA, reason: 'updated' });
        const batchCancelResp = await dashboardApp.request('http://127.0.0.1:4680/api/tasks/batch/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ids: [batchTaskA.id, batchTaskB.id] }),
        });
        expect(batchCancelResp.status).toBe(200);
        gatewayEvents.emitHealthChanged({ component: 'worker', healthy: true });
        gatewayEvents.emitTaskChanged({ reason: 'database_cleared', broadcast: true });

        let collected = '';
        for (let i = 0; i < 4; i += 1) {
            const { value, done } = await reader.read();
            if (done) break;
            collected += decoder.decode(value, { stream: true });
        }
        controller.abort();
        reader.releaseLock();

        const frames = collected
            .split('\n\n')
            .map((chunk) => chunk.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim())
            .filter((raw): raw is string => Boolean(raw))
            .map((raw) => JSON.parse(raw) as Record<string, unknown>);

        expect(collected).not.toContain(wsB);
        expect(frames.some((f) => f.taskId === 101)).toBe(false);
        expect(frames.some((f) => f.templateId === 201)).toBe(false);
        expect(frames.some((f) => f.taskId === 102)).toBe(false);
        expect(frames.some((f) => f.templateId === 202)).toBe(false);
        expect(frames.some((f) => f.templateId === 301 && f.cwd === wsA)).toBe(true);
        const batchEvt = frames.find((f) => f.reason === 'batch_cancelled') as { cwd?: string; taskIds?: number[] } | undefined;
        expect(batchEvt?.cwd).toBe(wsA);
        expect(batchEvt?.taskIds).toEqual([batchTaskA.id]);
        expect(batchEvt?.taskIds).not.toContain(batchTaskB.id);
        expect(frames.some((f) => f.component === 'worker')).toBe(true);
        expect(frames.some((f) => f.reason === 'database_cleared')).toBe(true);
    });

    test('GET /api/runs/by-session/:sessionId 支持 ?cwd= 隔离并如实返回失败 run 状态', async () => {
        const task = await TaskService.add({
            name: '重试后成功任务',
            agent: 'build',
            prompt: '检查状态',
            cwd: wsA,
        });
        const failedRun = await TaskRunService.create({
            taskId: task.id,
            status: 'running',
            sessionId: 'ses_failed_first_001',
        });
        await TaskRunService.fail(failedRun.id, '首次执行超时');
        await TaskRunService.create({
            taskId: task.id,
            status: 'done',
            sessionId: 'ses_ok_second_002',
            log: '重试成功',
        });
        getSqlite().query("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id);

        const wrongCwd = await dashboardApp.request(
            `http://127.0.0.1:4680/api/runs/by-session/ses_failed_first_001?cwd=${encodeURIComponent(wsB)}`,
        );
        expect(wrongCwd.status).toBe(404);

        const rightCwd = await dashboardApp.request(
            `http://127.0.0.1:4680/api/runs/by-session/ses_failed_first_001?cwd=${encodeURIComponent(wsA)}`,
        );
        expect(rightCwd.status).toBe(200);
        const body = await rightCwd.json() as { status: string; runStatus: string; taskStatus: string };
        expect(body.status).toBe('failed');
        expect(body.runStatus).toBe('failed');
        expect(body.taskStatus).toBe('done');

        // 历史库 status=NULL 但 finished_at 非空的已结束 run 不得被误判为 running
        const legacyFinishedRun = await TaskRunService.create({
            taskId: task.id,
            status: 'done',
            sessionId: 'ses_null_finished_003',
        });
        getSqlite().query('UPDATE task_runs SET status = NULL, finished_at = ? WHERE id = ?')
            .run(Math.floor(Date.now() / 1000), legacyFinishedRun.id);
        const legacyResp = await dashboardApp.request(
            `http://127.0.0.1:4680/api/runs/by-session/ses_null_finished_003?cwd=${encodeURIComponent(wsA)}`,
        );
        expect(legacyResp.status).toBe(200);
        const legacyBody = await legacyResp.json() as { status: string; runStatus: string; taskStatus: string };
        expect(legacyBody.status).toBe('done');
        expect(legacyBody.runStatus).toBe('done');
        expect(legacyBody.taskStatus).toBe('done');
    });

    test('GET /api/stats 正确累加 NULL/pending 状态、包含同秒耗时且不虚高串行短任务峰值并发', async () => {
        const t1 = await TaskService.add({ name: '待办A', agent: 'build', prompt: 'p1', cwd: wsA });
        const t2 = await TaskService.add({ name: '待办B', agent: 'build', prompt: 'p2', cwd: wsA });
        // 模拟历史库中 status=NULL 的待执行任务
        getSqlite().query('UPDATE tasks SET status = NULL WHERE id = ?').run(t2.id);

        const baseSec = Math.floor(Date.now() / 1000) - 20;
        const doneA = await TaskService.add({ name: '短任务1', agent: 'build', prompt: 'p3', cwd: wsA });
        const doneB = await TaskService.add({ name: '短任务2', agent: 'build', prompt: 'p4', cwd: wsA });
        getSqlite().query(
            "UPDATE tasks SET status = 'done', started_at = ?, finished_at = ? WHERE id IN (?, ?)",
        ).run(baseSec, baseSec, doneA.id, doneB.id);

        const r1 = await TaskRunService.create({ taskId: doneA.id, status: 'done' });
        const r2 = await TaskRunService.create({ taskId: doneB.id, status: 'done' });
        getSqlite().query(
            'UPDATE task_runs SET started_at = ?, finished_at = ? WHERE id = ?',
        ).run(baseSec, baseSec, r1.id);
        // 模拟同秒内先后串行的第二个任务 (baseSec.8 -> baseSec+1.4)，不应与同秒瞬时任务叠算为并发 2
        getSqlite().query(
            'UPDATE task_runs SET started_at = ?, finished_at = ? WHERE id = ?',
        ).run(baseSec, baseSec + 1, r2.id);

        const stats = await (await dashboardApp.request(
            `http://127.0.0.1:4680/api/stats?cwd=${encodeURIComponent(wsA)}`,
        )).json() as {
            byStatus: Record<string, number>;
            total: number;
            peakConcurrency: number;
            avgDurationMs: number;
        };
        expect(stats.total).toBe(4);
        expect(stats.byStatus.pending).toBe(2);
        expect(stats.byStatus.done).toBe(2);
        expect(Object.values(stats.byStatus).reduce((a, b) => a + b, 0)).toBe(stats.total);
        expect(stats.peakConcurrency).toBe(1);
        expect(stats.avgDurationMs).toBe(0);

        // 验证 /api/tasks 对 status=NULL 且有活跃 run 的任务正确返回 displayStatus='running'
        await TaskRunService.create({ taskId: t2.id, status: 'running' });
        const listResp = await (await dashboardApp.request(
            `http://127.0.0.1:4680/api/tasks?cwd=${encodeURIComponent(wsA)}`,
        )).json() as { tasks: Array<{ id: number; displayStatus: string }> };
        expect(listResp.tasks.find((item) => item.id === t2.id)?.displayStatus).toBe('running');
        expect(listResp.tasks.find((item) => item.id === t1.id)?.displayStatus).toBe('pending');
    });

    test('GET /api/templates 支持 limit/offset/page 分页并返回 total/totalPages', async () => {
        for (let i = 1; i <= 3; i += 1) {
            await TaskTemplateService.create({
                name: `分页模板-${i}`,
                agent: 'build',
                prompt: `内容 ${i}`,
                cwd: wsA,
                scheduleType: 'cron',
                cronExpr: '0 8 * * *',
            });
        }

        const page2 = await (await dashboardApp.request(
            `http://127.0.0.1:4680/api/templates?cwd=${encodeURIComponent(wsA)}&limit=2&page=2`,
        )).json() as { templates: Array<{ name: string }>; total: number; page: number; totalPages: number; offset: number };
        expect(page2.total).toBe(3);
        expect(page2.page).toBe(2);
        expect(page2.offset).toBe(2);
        expect(page2.totalPages).toBe(2);
        expect(page2.templates).toHaveLength(1);
    });

    test('Webhook 拒绝重定向、支持 2.4.3 tool_use 报错提取、可排空并覆盖取消/降预算/Watchdog/级联死信', async () => {
        // 1) 2.4.3 tool_use error 摘要提取
        const toolErrLog = JSON.stringify({
            type: 'tool_use',
            part: { tool: 'bash', state: { status: 'error', error: '数据库连接超时' } },
        });
        expect(extractOutputSummary(toolErrLog)).toContain('数据库连接超时');

        // 2) redirect: 'error' 与 5xx 重试耗尽 + drainPendingWebhooks
        let observedRedirect: string | undefined;
        let attempts = 0;
        const payload = buildTaskWebhookPayload(
            'task.failed',
            {
                id: 99,
                name: '测试任务',
                agent: 'build',
                model: null,
                variant: null,
                cwd: wsA,
                templateId: null,
                status: 'failed',
                metadata: null,
                startedAt: new Date(1000),
                finishedAt: new Date(2000),
                resultLog: '出错',
            },
            { id: 1, sessionId: null, status: 'failed' },
        );
        const ok = await dispatchTaskWebhook(payload, {
            url: 'http://127.0.0.1:3999/hook',
            maxAttempts: 2,
            fetchImpl: async (_input, init) => {
                observedRedirect = init?.redirect;
                attempts += 1;
                return new Response('server error', { status: 502 });
            },
        });
        expect(ok).toBe(false);
        expect(observedRedirect).toBe('error');
        expect(attempts).toBe(2);

        // 3) drainPendingWebhooks 等待在途回调完成
        let finishedSlow = false;
        void dispatchTaskWebhook(payload, {
            url: 'http://127.0.0.1:3999/hook',
            maxAttempts: 1,
            fetchImpl: async () => {
                await new Promise((r) => setTimeout(r, 60));
                finishedSlow = true;
                return new Response('ok', { status: 200 });
            },
        });
        await drainPendingWebhooks(1_000);
        expect(finishedSlow).toBe(true);

        // 4) API 取消非运行任务 + 级联下游死信 + 降低重试预算死信 + Watchdog 恢复触发真实本地 Webhook 接收器
        const receivedEvents: Array<{ event: string; taskId: number }> = [];
        const webhookServer = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(req) {
                const body = await req.json() as { event: string; task: { id: number } };
                receivedEvents.push({ event: body.event, taskId: body.task.id });
                return new Response('ok', { status: 200 });
            },
        });
        const prevWebhookUrl = process.env.SUPERTASK_WEBHOOK_URL;
        process.env.SUPERTASK_WEBHOOK_URL = `http://127.0.0.1:${webhookServer.port}/hook`;
        try {
            const parent = await TaskService.add({ name: '前置任务', agent: 'build', prompt: 'p', cwd: wsA });
            const child = await TaskService.add({
                name: '下游任务',
                agent: 'build',
                prompt: 'c',
                cwd: wsA,
                dependsOn: parent.id,
            });
            const cancelResp = await dashboardApp.request(`http://127.0.0.1:4680/api/tasks/${parent.id}/cancel`, {
                method: 'POST',
            });
            expect(cancelResp.status).toBe(200);

            // 降低已失败任务重试预算至死信
            const budgetTask = await TaskService.add({
                name: '降预算任务',
                agent: 'build',
                prompt: 'b',
                cwd: wsA,
                maxRetries: 3,
            });
            getSqlite().query("UPDATE tasks SET status = 'failed', retry_count = 2 WHERE id = ?").run(budgetTask.id);
            const putResp = await dashboardApp.request(`http://127.0.0.1:4680/api/tasks/${budgetTask.id}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    name: '降预算任务',
                    agent: 'build',
                    prompt: 'b',
                    cwd: wsA,
                    maxRetries: 1,
                }),
            });
            expect(putResp.status).toBe(200);

            // Watchdog 恢复 HTTP Runner 僵死 run 并发送 Webhook
            const staleTask = await TaskService.add({
                name: 'Watchdog 回调任务',
                agent: 'build',
                prompt: 'w',
                cwd: wsA,
                maxRetries: 0,
            });
            getSqlite().query("UPDATE tasks SET status = 'running' WHERE id = ?").run(staleTask.id);
            await TaskRunService.create({
                taskId: staleTask.id,
                status: 'running',
                workerPid: 99_999_999,
                lockedAt: Date.now() - 120_000,
                lockedBy: 'gateway-99999999:launch:test-webhook',
                launchProtocol: HTTP_RUNNER_LAUNCH_PROTOCOL,
            });
            await checkHeartbeats(10_000);
            await drainPendingWebhooks(2_000);

            expect(receivedEvents).toContainEqual({ event: 'task.cancelled', taskId: parent.id });
            expect(receivedEvents).toContainEqual({ event: 'task.dead_letter', taskId: child.id });
            expect(receivedEvents).toContainEqual({ event: 'task.dead_letter', taskId: budgetTask.id });
            expect(receivedEvents).toContainEqual({ event: 'task.dead_letter', taskId: staleTask.id });
        } finally {
            if (prevWebhookUrl === undefined) delete process.env.SUPERTASK_WEBHOOK_URL;
            else process.env.SUPERTASK_WEBHOOK_URL = prevWebhookUrl;
            webhookServer.stop(true);
        }
    });

    test('PM2 刷新环境支持显式更新/清空平台密钥并保持 DB 作用域固定，sanitizedChildEnv 完整剥离敏感项', () => {
        const savedApi = process.env.SUPERTASK_API_TOKEN;
        const savedWebhook = process.env.SUPERTASK_WEBHOOK_URL;
        const savedRunner = process.env.SUPERTASK_RUNNER;
        const savedDb = process.env.SUPERTASK_DB_PATH;
        try {
            const oldRuntime = {
                gatewayEntry: '/old/gateway.js',
                bunPath: '/usr/local/bin/bun',
                cwd: wsA,
                env: {
                    HOME: '/Users/old',
                    PATH: '/usr/local/bin:/usr/bin',
                    PM2_HOME: '/Users/old/.pm2',
                    SUPERTASK_DB_PATH: '/old/tasks.db',
                    SUPERTASK_API_TOKEN: 'old-token',
                    SUPERTASK_WEBHOOK_URL: 'http://127.0.0.1:3001/old',
                    SUPERTASK_RUNNER: 'opencode-server',
                },
            };

            // 1) 终端未传平台变量时保留旧值，DB 作用域保持不变
            delete process.env.SUPERTASK_API_TOKEN;
            delete process.env.SUPERTASK_WEBHOOK_URL;
            delete process.env.SUPERTASK_RUNNER;
            process.env.SUPERTASK_DB_PATH = '/new/other.db';
            const preserved = refreshGatewayExecutionEnvironment(oldRuntime, '/new/gateway.js');
            expect(preserved.env.SUPERTASK_DB_PATH).toBe('/old/tasks.db');
            expect(preserved.env.SUPERTASK_API_TOKEN).toBe('old-token');
            expect(preserved.env.SUPERTASK_WEBHOOK_URL).toBe('http://127.0.0.1:3001/old');
            expect(preserved.env.SUPERTASK_RUNNER).toBe('opencode-server');

            // 2) 显式轮换与清空平台变量生效
            process.env.SUPERTASK_API_TOKEN = 'rotated-token';
            process.env.SUPERTASK_WEBHOOK_URL = '';
            const rotated = refreshGatewayExecutionEnvironment(oldRuntime, '/new/gateway.js');
            expect(rotated.env.SUPERTASK_API_TOKEN).toBe('rotated-token');
            expect(rotated.env.SUPERTASK_WEBHOOK_URL).toBeUndefined();
            expect(rotated.env.SUPERTASK_DB_PATH).toBe('/old/tasks.db');

            // 3) sanitizedChildEnv 剥离全部 5 个网关与服务端密钥
            const clean = sanitizedChildEnv({
                PATH: '/usr/bin',
                SUPERTASK_API_TOKEN: 't',
                SUPERTASK_WEBHOOK_SECRET: 's',
                SUPERTASK_WEBHOOK_URL: 'http://x',
                OPENCODE_PASSWORD: 'p1',
                OPENCODE_SERVER_PASSWORD: 'p2',
            }, { PWD: wsA });
            expect(clean.PATH).toBe('/usr/bin');
            expect(clean.PWD).toBe(wsA);
            expect(clean.SUPERTASK_API_TOKEN).toBeUndefined();
            expect(clean.SUPERTASK_WEBHOOK_SECRET).toBeUndefined();
            expect(clean.SUPERTASK_WEBHOOK_URL).toBeUndefined();
            expect(clean.OPENCODE_PASSWORD).toBeUndefined();
            expect(clean.OPENCODE_SERVER_PASSWORD).toBeUndefined();
        } finally {
            if (savedApi === undefined) delete process.env.SUPERTASK_API_TOKEN;
            else process.env.SUPERTASK_API_TOKEN = savedApi;
            if (savedWebhook === undefined) delete process.env.SUPERTASK_WEBHOOK_URL;
            else process.env.SUPERTASK_WEBHOOK_URL = savedWebhook;
            if (savedRunner === undefined) delete process.env.SUPERTASK_RUNNER;
            else process.env.SUPERTASK_RUNNER = savedRunner;
            if (savedDb === undefined) delete process.env.SUPERTASK_DB_PATH;
            else process.env.SUPERTASK_DB_PATH = savedDb;
        }
    });

    test('OpenCodeServerRunner 支持 OPENCODE_SERVER_PASSWORD 回退与跨分片 CRLF SSE 解析', async () => {
        expect(resolveOpenCodeServerPassword(undefined, { OPENCODE_SERVER_PASSWORD: 'srv-pass' })).toBe('srv-pass');

        const task = await TaskService.add({ name: 'CRLF SSE 测试', agent: 'build', prompt: 'hi', cwd: wsA });
        const enc = new TextEncoder();
        const splitCrlfStream = new ReadableStream<Uint8Array>({
            start(controller) {
                const ev1 = `data: ${JSON.stringify({ type: 'session.text.delta', data: { sessionID: 'ses_crlf', delta: '分段' } })}`;
                const ev2 = `data: ${JSON.stringify({ type: 'session.text.delta', data: { sessionID: 'ses_crlf', delta: 'CR' } })}`;
                const ev3 = `data: ${JSON.stringify({ type: 'session.execution.succeeded', data: { sessionID: 'ses_crlf' } })}`;
                // 同时覆盖跨 chunk 的 \r + \n 边界与独立 \r\r 帧分隔
                controller.enqueue(enc.encode(`${ev1}\r`));
                controller.enqueue(enc.encode(`\n\r\n${ev2}\r\r${ev3}\r\r`));
                controller.close();
            },
        });
        const chunks: string[] = [];
        const runner = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'pw',
            fetchImpl: (async (input: string | URL, init?: RequestInit) => {
                const url = new URL(String(input));
                if (url.pathname === '/api/agent') {
                    return new Response(JSON.stringify({ data: [{ id: 'build', mode: 'primary' }] }), { status: 200 });
                }
                if (url.pathname === '/api/session' && init?.method === 'POST') {
                    return new Response(JSON.stringify({ data: { id: 'ses_crlf' } }), { status: 200 });
                }
                if (url.pathname === '/api/session/ses_crlf' && init?.method === 'PATCH') {
                    return new Response(null, { status: 204 });
                }
                if (url.pathname === '/api/event') {
                    return new Response(splitCrlfStream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
                }
                if (url.pathname === '/api/session/ses_crlf/prompt') {
                    return new Response(JSON.stringify({ data: { id: 'm1' } }), { status: 200 });
                }
                return new Response('not found', { status: 404 });
            }) as typeof fetch,
        });
        const res = await runner.execute({
            task,
            runId: 1,
            cwd: wsA,
            agent: 'build',
            model: null,
            variant: null,
            prompt: 'hi',
            title: 'CRLF',
            metadata: null,
            signal: new AbortController().signal,
            onSessionId: () => undefined,
            onOutputChunk: (c) => chunks.push(c),
        });
        expect(res).toEqual({ ok: true, sessionId: 'ses_crlf' });
        expect(chunks.join('')).toContain('分段');
        expect(chunks.join('')).toContain('CR');
    });

    test('CLI logs SSE 与 wakeGateway 在开启 SUPERTASK_API_TOKEN 时先校验本机锁再附带 Bearer Token', async () => {
        // 1) tryFollowViaSse 在开启 token 且本机锁与 /health 匹配时携带 Authorization 头
        process.env.SUPERTASK_API_TOKEN = 'cli-secret-token';
        const now = Date.now();
        getSqlite().query(
            'INSERT OR REPLACE INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at, version) VALUES (1, ?, ?, ?, ?, ?)',
        ).run(process.pid, now, now, now, '0.3.2');

        let seenStreamAuth = '';
        const followed = await tryFollowViaSse(
            1,
            () => undefined,
            new AbortController().signal,
            {
                baseUrl: 'http://127.0.0.1:4680',
                fetchImpl: async (input, init) => {
                    const url = new URL(String(input));
                    if (url.pathname === '/health') {
                        return new Response(JSON.stringify({
                            pid: process.pid,
                            dbPath: ':memory:',
                            lock: { pid: process.pid, readyAt: now },
                        }), { status: 200 });
                    }
                    const headers = (init?.headers ?? {}) as Record<string, string>;
                    seenStreamAuth = headers.authorization ?? '';
                    const enc = new TextEncoder();
                    return new Response(new ReadableStream({
                        start(controller) {
                            controller.enqueue(enc.encode('event: done\ndata: {"runId":1,"status":"done"}\n\n'));
                            controller.close();
                        },
                    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
                },
            },
        );
        expect(followed).toBe(true);
        expect(seenStreamAuth).toBe('Bearer cli-secret-token');

        // 2) wakeGateway 开启 token 时：先验 /health 匹配本地 DB 锁，不匹配则绝不发送 Bearer token
        const dbPath = join(tempRoot, 'wake.db');
        const cfgPath = join(tempRoot, 'supertask.json');
        const lockDb = new Database(dbPath);
        lockDb.exec(`
            CREATE TABLE gateway_lock (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                pid INTEGER NOT NULL,
                acquired_at INTEGER NOT NULL,
                heartbeat_at INTEGER NOT NULL,
                ready_at INTEGER,
                version TEXT
            );
        `);
        lockDb.query('INSERT INTO gateway_lock (id, pid, acquired_at, heartbeat_at, ready_at, version) VALUES (1, ?, ?, ?, ?, ?)')
            .run(process.pid, now, now, now, '0.3.2');
        lockDb.close();
        writeFileSync(cfgPath, JSON.stringify({ dashboard: { enabled: true, port: 4680 } }));

        let leakedAuth = '';
        const wrongTarget = await wakeGateway('cli:add', {
            env: {
                SUPERTASK_DB_PATH: dbPath,
                SUPERTASK_CONFIG_PATH: cfgPath,
                SUPERTASK_API_TOKEN: 'wake-secret-token',
            },
            fetchImpl: async (input, init) => {
                const url = new URL(String(input));
                if (url.pathname === '/health') {
                    return new Response(JSON.stringify({ pid: 99999, lock: { pid: 99999, readyAt: now } }), { status: 200 });
                }
                leakedAuth = ((init?.headers ?? {}) as Record<string, string>).authorization ?? '';
                return new Response(null, { status: 204 });
            },
        });
        expect(wrongTarget).toBe(false);
        expect(leakedAuth).toBe('');

        let verifiedAuth = '';
        const rightTarget = await wakeGateway('cli:add', {
            env: {
                SUPERTASK_DB_PATH: dbPath,
                SUPERTASK_CONFIG_PATH: cfgPath,
                SUPERTASK_API_TOKEN: 'wake-secret-token',
            },
            fetchImpl: async (input, init) => {
                const url = new URL(String(input));
                if (url.pathname === '/health') {
                    return new Response(JSON.stringify({
                        pid: process.pid,
                        dbPath,
                        lock: { pid: process.pid, readyAt: now },
                    }), { status: 200 });
                }
                verifiedAuth = ((init?.headers ?? {}) as Record<string, string>).authorization ?? '';
                return new Response(null, { status: 204 });
            },
        });
        expect(rightTarget).toBe(true);
        expect(verifiedAuth).toBe('Bearer wake-secret-token');

        // /health 缺失 dbPath 或返回非本库路径时，wakeGateway 也拒绝发送 Bearer Token
        let missingDbPathAuth = '';
        const missingDbTarget = await wakeGateway('cli:add', {
            env: {
                SUPERTASK_DB_PATH: dbPath,
                SUPERTASK_CONFIG_PATH: cfgPath,
                SUPERTASK_API_TOKEN: 'wake-secret-token',
            },
            fetchImpl: async (input, init) => {
                const url = new URL(String(input));
                if (url.pathname === '/health') {
                    return new Response(JSON.stringify({
                        pid: process.pid,
                        lock: { pid: process.pid, readyAt: now },
                    }), { status: 200 });
                }
                missingDbPathAuth = ((init?.headers ?? {}) as Record<string, string>).authorization ?? '';
                return new Response(null, { status: 204 });
            },
        });
        expect(missingDbTarget).toBe(false);
        expect(missingDbPathAuth).toBe('');
    });

    test('Watchdog 对远端中断失败保持隔离，且关闭已取消任务的僵死 run 时补发 task.cancelled Webhook', async () => {
        const received: Array<{ event: string; taskId: number }> = [];
        const hookServer = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(req) {
                const body = await req.json() as { event: string; task: { id: number } };
                received.push({ event: body.event, taskId: body.task.id });
                return new Response('ok', { status: 200 });
            },
        });
        const failingOpenCode = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            fetch() {
                return new Response('upstream error', { status: 503 });
            },
        });
        const prevUrl = process.env.OPENCODE_URL;
        const prevPwd = process.env.OPENCODE_PASSWORD;
        const prevHook = process.env.SUPERTASK_WEBHOOK_URL;
        process.env.SUPERTASK_WEBHOOK_URL = `http://127.0.0.1:${hookServer.port}/hook`;
        try {
            // 1) 远端 OpenCode 中断返回 503 时，Watchdog 保持隔离而不是直接恢复双写
            process.env.OPENCODE_URL = `http://127.0.0.1:${failingOpenCode.port}`;
            process.env.OPENCODE_PASSWORD = 'secret';
            const t1 = await TaskService.add({ name: '远端中断失败', agent: 'build', prompt: 'p', cwd: wsA });
            getSqlite().query("UPDATE tasks SET status = 'running' WHERE id = ?").run(t1.id);
            await TaskRunService.create({
                taskId: t1.id,
                status: 'running',
                sessionId: 'ses_remote_503',
                workerPid: 99_999_999,
                lockedAt: Date.now() - 120_000,
                lockedBy: 'gateway-99999999:launch:remote-503',
                launchProtocol: HTTP_RUNNER_LAUNCH_PROTOCOL,
            });
            const qRes = await checkHeartbeats(10_000);
            expect(qRes.quarantinedRuns).toBe(1);
            expect(qRes.recoveredRuns).toBe(0);

            // 2) 未配置远端地址时，已取消任务的僵死 run 被 Watchdog 关闭并补发 task.cancelled Webhook
            delete process.env.OPENCODE_URL;
            delete process.env.OPENCODE_PASSWORD;
            const t2 = await TaskService.add({ name: '停机前取消', agent: 'build', prompt: 'p2', cwd: wsA });
            getSqlite().query("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(t2.id);
            await TaskRunService.create({
                taskId: t2.id,
                status: 'running',
                sessionId: 'ses_cancelled_stale',
                workerPid: 99_999_999,
                lockedAt: Date.now() - 120_000,
                lockedBy: 'gateway-99999999:launch:cancelled-stale',
                launchProtocol: HTTP_RUNNER_LAUNCH_PROTOCOL,
            });
            await checkHeartbeats(10_000);
            await drainPendingWebhooks(2_000);
            expect(received).toContainEqual({ event: 'task.cancelled', taskId: t2.id });
        } finally {
            if (prevUrl === undefined) delete process.env.OPENCODE_URL;
            else process.env.OPENCODE_URL = prevUrl;
            if (prevPwd === undefined) delete process.env.OPENCODE_PASSWORD;
            else process.env.OPENCODE_PASSWORD = prevPwd;
            if (prevHook === undefined) delete process.env.SUPERTASK_WEBHOOK_URL;
            else process.env.SUPERTASK_WEBHOOK_URL = prevHook;
            hookServer.stop(true);
            failingOpenCode.stop(true);
        }
    });
});
