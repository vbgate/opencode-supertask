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

    test('OpenCodeServerRunner 通过常驻 HTTP API 创建会话并收集输出', async () => {
        const task = await TaskService.add({
            name: '常驻运行时测试',
            agent: 'build',
            prompt: '汇报状态',
            cwd: wsA,
        });
        const seenSessions: string[] = [];
        const chunks: string[] = [];
        const runner = new OpenCodeServerRunner({
            baseUrl: 'http://127.0.0.1:5001',
            password: 'test-password',
            fetchImpl: (async (input: string | URL) => {
                const url = String(input);
                if (url.endsWith('/api/session')) {
                    return new Response(JSON.stringify({ data: { id: 'ses_srv_001' } }), { status: 200 });
                }
                if (url.endsWith('/api/session/ses_srv_001/message')) {
                    return new Response(JSON.stringify({
                        data: { parts: [{ type: 'text', text: '常驻运行时执行完成' }] },
                    }), { status: 200 });
                }
                return new Response('not found', { status: 404 });
            }) as typeof fetch,
        });

        const controller = new AbortController();
        const res = await runner.execute({
            task,
            runId: 1,
            cwd: wsA,
            agent: 'build',
            model: 'zhipuai-coding-plan/glm-5.4',
            variant: null,
            prompt: '汇报状态',
            title: '常驻运行时测试',
            metadata: { appId: 'ops' },
            signal: controller.signal,
            onSessionId: (sid) => seenSessions.push(sid),
            onOutputChunk: (chunk) => chunks.push(chunk),
        });
        expect(res).toEqual({ ok: true, sessionId: 'ses_srv_001' });
        expect(seenSessions).toEqual(['ses_srv_001']);
        expect(chunks.join('')).toContain('常驻运行时执行完成');
    });
});
