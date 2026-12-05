import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { execSync, spawnSync } from 'child_process';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { renderTaskDetail, renderTaskList, renderTaskLogs, renderTaskStatus } from '../src/cli/output';
import { resolveWakeTargetUrl, wakeGateway } from '../src/cli/gateway-wake';
import type { Task } from '../src/core/db/schema';

const CLI = 'bun run src/cli/index.ts';
let testDbPath: string;

function run(args: string): string {
    return execSync(`${CLI} ${args}`, {
        encoding: 'utf-8',
        timeout: 10000,
        env: { ...process.env, SUPERTASK_DB_PATH: testDbPath },
    });
}

function runJson<T>(args: string): T {
    return JSON.parse(run(args)) as T;
}

beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'supertask-cli-test-'));
    testDbPath = join(dir, `${randomUUID()}.db`);
});

afterAll(() => {
    if (testDbPath) {
        rmSync(dirname(testDbPath), { recursive: true, force: true });
    }
});

describe('CLI integration', () => {
    let taskId1: number;

    test('add task', () => {
        const result = runJson<{ id: number; status: string }>(
            `add --name "集成测试任务A" --agent "test-agent" --model "openai/test-model" --variant "high" --prompt "测试提示词" --importance 4 --urgency 5 --max-retries 2 --retry-backoff 5s --timeout 2min`,
        );
        expect(result.id).toBeGreaterThan(0);
        expect(result.status).toBe('created');
        taskId1 = result.id;
    });

    test('add task with batch', () => {
        const result = runJson<{ id: number; status: string }>(
            `add --name "批次任务B" --agent "test-agent" --prompt "批次测试" --batch "batch-test-001"`,
        );
        expect(result.id).toBeGreaterThan(0);
    });

    test('list tasks', () => {
        const tasks = runJson<Array<{ id: number; name: string }>>('list --limit 5');
        expect(tasks.length).toBeGreaterThan(0);
    });

    test('get task by id', () => {
        const task = runJson<{ id: number; name: string; status: string; variant: string; maxRetries: number; retryBackoffMs: number; timeoutMs: number }>(`get --id ${taskId1}`);
        expect(task.id).toBe(taskId1);
        expect(task.name).toBe('集成测试任务A');
        expect(task.variant).toBe('high');
        expect(task.maxRetries).toBe(2);
        expect(task.retryBackoffMs).toBe(5000);
        expect(task.timeoutMs).toBe(120000);
    });

    test('edit pending task model and priority', () => {
        const edited = runJson<{ id: number; status: string; updated: boolean }>(
            `edit --id ${taskId1} --model "openai/gpt-5" --variant "xhigh" --prompt "修改后的提示词" --importance 5 --urgency 2 --clear-batch --retry-backoff 10s --clear-timeout`,
        );
        expect(edited).toEqual({ id: taskId1, status: 'pending', updated: true });
        const task = runJson<{
            model: string; variant: string; prompt: string; importance: number; urgency: number;
            batchId: string | null; retryBackoffMs: number; timeoutMs: number | null;
        }>(`get --id ${taskId1}`);
        expect(task).toMatchObject({
            model: 'openai/gpt-5', variant: 'xhigh', prompt: '修改后的提示词', importance: 5, urgency: 2,
            batchId: null, retryBackoffMs: 10_000, timeoutMs: null,
        });
    });

    test('clear pending task variant', () => {
        runJson(`edit --id ${taskId1} --clear-variant`);
        expect(runJson<{ variant: string | null }>(`get --id ${taskId1}`).variant).toBeNull();
    });

    test('next returns a pending task', () => {
        const task = runJson<{ id: number } | { id: null }>('next');
        expect(task).toBeDefined();
    });

    test('cancel task', () => {
        const added = runJson<{ id: number }>(
            `add --name "取消测试" --agent "test-agent" --prompt "取消"`,
        );
        const cancelled = runJson<{ id: number; status: string }>(`cancel --id ${added.id}`);
        expect(cancelled.status).toBe('cancelled');
    });

    test('run abandon 需要强确认并只关闭已取消的旧版无 PID run', () => {
        const added = runJson<{ id: number }>(
            'add --name "旧版隔离任务" --agent "test-agent" --prompt "人工确认恢复"',
        );
        const sqlite = new Database(testDbPath);
        let runId: number;
        try {
            sqlite.query("UPDATE tasks SET status = 'running' WHERE id = ?").run(added.id);
            const row = sqlite.query(`
                INSERT INTO task_runs (task_id, status, worker_pid, child_pid, launch_protocol)
                VALUES (?, 'running', 2147483647, NULL, NULL)
                RETURNING id
            `).get(added.id) as { id: number };
            runId = row.id;
        } finally {
            sqlite.close();
        }

        const cancelled = runJson<{ status: string }>(`cancel --id ${added.id}`);
        expect(cancelled.status).toBe('cancelled');

        const denied = spawnSync(
            'bun',
            ['run', 'src/cli/index.ts', 'run', 'abandon', '--id', String(runId)],
            {
                cwd: process.cwd(),
                encoding: 'utf8',
                env: { ...process.env, SUPERTASK_DB_PATH: testDbPath },
            },
        );
        expect(denied.status).not.toBe(0);
        expect(`${denied.stdout}${denied.stderr}`).toContain('--confirm ABANDON');

        const abandoned = runJson<{
            runId: number;
            taskId: number;
            runStatus: string;
            taskStatus: string;
        }>(`run abandon --id ${runId} --confirm ABANDON`);
        expect(abandoned).toEqual({
            runId,
            taskId: added.id,
            runStatus: 'failed',
            taskStatus: 'cancelled',
        });

        const checked = new Database(testDbPath, { readonly: true });
        try {
            const run = checked.query('SELECT status FROM task_runs WHERE id = ?').get(runId) as { status: string };
            const task = checked.query('SELECT status FROM tasks WHERE id = ?').get(added.id) as { status: string };
            expect(run.status).toBe('failed');
            expect(task.status).toBe('cancelled');
        } finally {
            checked.close();
        }
    });

    test('stats', () => {
        const stats = runJson<Record<string, number>>('status');
        expect(stats.total).toBeGreaterThan(0);
        expect(typeof stats.done).toBe('number');
    });

    test('delete task', () => {
        const added = runJson<{ id: number }>(
            `add --name "删除测试" --agent "test-agent" --prompt "删除"`,
        );
        const result = runJson<{ deleted: boolean }>(`delete --id ${added.id}`);
        expect(result.deleted).toBe(true);
    });

    test('删除不存在的任务或模板返回非零退出码', () => {
        for (const args of [['delete', '--id', '999999'], ['template', 'delete', '--id', '999999']]) {
            const result = spawnSync('bun', ['run', 'src/cli/index.ts', ...args], {
                encoding: 'utf-8', timeout: 10_000, env: { ...process.env, SUPERTASK_DB_PATH: testDbPath },
            });
            expect(result.status).toBe(1);
            expect(JSON.parse(result.stdout)).toEqual({ deleted: false, id: 999999 });
        }
    });

    test('list by status', () => {
        const tasks = runJson<Array<{ id: number }>>('list --status done --limit 10');
        expect(Array.isArray(tasks)).toBe(true);
    });

    test('add supports --prompt-file and rejects conflicting/missing prompts', () => {
        const promptFile = join(dirname(testDbPath), 'prompt.txt');
        writeFileSync(promptFile, '来自文件的多行提示词\n第二行');
        const added = runJson<{ id: number; status: string }>(
            `add --name "文件提示词任务" --agent "file-agent" --prompt-file ${JSON.stringify(promptFile)}`,
        );
        expect(added.status).toBe('created');
        const task = runJson<{ prompt: string; agent: string }>(`get --id ${added.id}`);
        expect(task.prompt).toBe('来自文件的多行提示词\n第二行');

        const conflict = spawnSync('bun', ['run', 'src/cli/index.ts', 'add', '-n', 'x', '-a', 'b', '-p', 'inline', '--prompt-file', promptFile], {
            encoding: 'utf-8',
            env: { ...process.env, SUPERTASK_DB_PATH: testDbPath },
        });
        expect(conflict.status).not.toBe(0);

        const missing = spawnSync('bun', ['run', 'src/cli/index.ts', 'add', '-n', 'x', '-a', 'b'], {
            encoding: 'utf-8',
            env: { ...process.env, SUPERTASK_DB_PATH: testDbPath },
        });
        expect(missing.status).not.toBe(0);
    });

    test('clone task with overrides and list search/agent/all excludes giant resultLog', () => {
        const cloned = runJson<{ id: number; clonedFrom: number; status: string }>(
            `clone --id ${taskId1} --title "克隆后的任务" --prompt "克隆提示词" --batch "clone-batch"`,
        );
        expect(cloned.clonedFrom).toBe(taskId1);
        expect(cloned.status).toBe('pending');

        const sqlite = new Database(testDbPath);
        let runId: number;
        try {
            sqlite.query("UPDATE tasks SET status = 'done', result_log = ? WHERE id = ?")
                .run('HUGE_RESULT_LOG_'.repeat(1_000), cloned.id);
            const inserted = sqlite.query(`
                INSERT INTO task_runs (task_id, status, session_id, log)
                VALUES (?, 'done', 'ses_cli_logs', ?)
                RETURNING id
            `).get(cloned.id, 'alpha\nbeta\ngamma\ndelta') as { id: number };
            runId = inserted.id;
            // 插入一个其他目录的任务用于验证 --all
            sqlite.query(`
                INSERT INTO tasks (name, agent, prompt, cwd, status)
                VALUES ('跨项目任务', 'other-agent', 'p', '/tmp', 'pending')
            `).run();
        } finally {
            sqlite.close();
        }

        const searched = runJson<Array<{ id: number; name: string; resultLog: string | null }>>(
            'list --search "克隆后的任务" --agent "test-agent"',
        );
        expect(searched).toHaveLength(1);
        expect(searched[0].id).toBe(cloned.id);
        expect(searched[0].resultLog).toBeNull();

        const crossProject = runJson<Array<{ name: string }>>('list --all --agent "other-agent"');
        expect(crossProject.some((item) => item.name === '跨项目任务')).toBe(true);

        const logsByTask = runJson<{ taskId: number; runId: number; sessionId: string; truncated: boolean; log: string }>(
            `logs --id ${cloned.id} --tail 2`,
        );
        expect(logsByTask).toMatchObject({
            taskId: cloned.id,
            runId,
            sessionId: 'ses_cli_logs',
            truncated: true,
            log: 'gamma\ndelta',
        });

        const logsByRun = runJson<{ runId: number; log: string }>(`logs --run-id ${runId} --tail 1`);
        expect(logsByRun).toMatchObject({ runId, log: 'delta' });

        const followed = spawnSync('bun', ['run', 'src/cli/index.ts', 'logs', '--id', String(cloned.id), '--tail', '2', '--follow'], {
            encoding: 'utf-8',
            timeout: 10_000,
            env: { ...process.env, SUPERTASK_DB_PATH: testDbPath },
        });
        expect(followed.status).toBe(0);
        expect(followed.stdout).toContain('gamma\ndelta');
    });
});

describe('CLI template', () => {
    let templateId: number;

    test('template add', () => {
        const result = runJson<{ id: number; status: string; nextRunAt: number | null }>(
            `template add --name "测试模板" --agent "test-agent" --model "openai/test-model" --variant "high" --prompt "定时任务" --type cron --cron "0 9 * * *" --batch "每日批次" --retry-backoff 5s --timeout 2min`,
        );
        expect(result.id).toBeGreaterThan(0);
        expect(result.status).toBe('created');
        expect(result.nextRunAt).not.toBeNull();
        templateId = result.id;
    });

    test('template edit updates fields and recomputes nextRunAt', () => {
        const edited = runJson<{ id: number; updated: boolean; scheduleType: string; nextRunAt: number | null }>(
            `template edit --id ${templateId} --name "已编辑模板" --type recurring --interval 30min --clear-variant`,
        );
        expect(edited).toMatchObject({ id: templateId, updated: true, scheduleType: 'recurring' });
        expect(edited.nextRunAt).not.toBeNull();
        const templates = runJson<Array<{ id: number; name: string; variant: string | null; intervalMs: number | null }>>('template list');
        expect(templates.find((item) => item.id === templateId)).toMatchObject({
            name: '已编辑模板',
            variant: null,
            intervalMs: 1_800_000,
        });
    });

    test('template trigger enqueues a task queryable by list --template', () => {
        const triggered = runJson<{ templateId: number; taskId: number; status: string; triggered: boolean }>(
            `template trigger --id ${templateId}`,
        );
        expect(triggered).toMatchObject({ templateId, status: 'pending', triggered: true });
        expect(triggered.taskId).toBeGreaterThan(0);

        const byTemplate = runJson<Array<{ id: number; templateId: number }>>(`list --template ${templateId}`);
        expect(byTemplate.some((item) => item.id === triggered.taskId && item.templateId === templateId)).toBe(true);
    });

    test('template list', () => {
        const templates = runJson<Array<{ id: number; cwd: string; batchId: string; retryBackoffMs: number; timeoutMs: number }>>('template list');
        expect(templates.length).toBeGreaterThan(0);
        const template = templates.find((item) => item.id === templateId)!;
        expect(template.cwd).toBe(process.cwd());
        expect(template.batchId).toBe('每日批次');
        expect(template.retryBackoffMs).toBe(5000);
        expect(template.timeoutMs).toBe(120000);
    });

    test('template disable', () => {
        const result = runJson<{ id: number; enabled: boolean }>(`template disable --id ${templateId}`);
        expect(result.enabled).toBe(false);
    });

    test('template enable', () => {
        const result = runJson<{ id: number; enabled: boolean }>(`template enable --id ${templateId}`);
        expect(result.enabled).toBe(true);
    });

    test('template delete', () => {
        const result = runJson<{ deleted: boolean; id: number }>(`template delete --id ${templateId}`);
        expect(result.deleted).toBe(true);
    });
});

describe('CLI output formatters & Gateway wake', () => {
    const sampleTask: Task = {
        id: 7,
        name: '编译检查',
        agent: 'build',
        model: 'openai/gpt-5',
        variant: 'high',
        prompt: '运行 bun run typecheck',
        cwd: process.cwd(),
        category: 'test',
        importance: 4,
        urgency: 5,
        batchId: 'ci-1',
        dependsOn: null,
        status: 'pending',
        createdAt: new Date('2026-01-01T00:00:00Z'),
        startedAt: null,
        finishedAt: null,
        resultLog: null,
        retryCount: 0,
        maxRetries: 3,
        retryBackoffMs: 30_000,
        retryAfter: null,
        timeoutMs: null,
        templateId: null,
        scheduledAt: null,
        metadata: null,
    };

    test('TTY 输出紧凑可读摘要，非 TTY 或 --json 保持可解析 JSON', () => {
        const stats = { total: 3, pending: 1, running: 1, done: 1, failed: 0, dead_letter: 0, cancelled: 0 };
        expect(renderTaskStatus(stats, { isTTY: true, locale: 'zh-CN' })).toContain('总计 3');
        expect(JSON.parse(renderTaskStatus(stats, { isTTY: true, json: true }))).toEqual(stats);
        expect(JSON.parse(renderTaskStatus(stats, { isTTY: false }))).toEqual(stats);

        const ttyTable = renderTaskList([sampleTask], { isTTY: true, locale: 'en' });
        expect(ttyTable).toContain('#7');
        expect(ttyTable).toContain('U5/I4');
        expect(JSON.parse(renderTaskList([sampleTask], { isTTY: false }))).toHaveLength(1);

        const ttyDetail = renderTaskDetail(sampleTask, { isTTY: true, locale: 'zh-CN' });
        expect(ttyDetail).toContain('#7 编译检查 [pending]');
        expect(ttyDetail).toContain('openai/gpt-5#high');
        expect(JSON.parse(renderTaskDetail(sampleTask, { isTTY: true, json: true }))).toMatchObject({ id: 7 });

        const logsPayload = {
            taskId: 7,
            runId: 12,
            status: 'done',
            sessionId: 'ses_1',
            totalLength: 5,
            truncated: false,
            log: 'hello',
        };
        expect(renderTaskLogs(logsPayload, { isTTY: true, locale: 'en' })).toContain('task #7 · run #12 · done');
        expect(JSON.parse(renderTaskLogs(logsPayload, { isTTY: false }))).toEqual(logsPayload);
    });

    test('wakeGateway 在隔离 DB 无配对配置时跳过，在匹配配置时唤醒本机服务且超时不抛错', async () => {
        expect(resolveWakeTargetUrl({ SUPERTASK_DB_PATH: '/tmp/isolated.db' })).toBeNull();

        const receivedReasons: Array<string | null> = [];
        const server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            async fetch(request) {
                if (new URL(request.url).pathname === '/api/internal/wake' && request.method === 'POST') {
                    const body = await request.json() as { reason?: string };
                    receivedReasons.push(body.reason ?? null);
                    return new Response(null, { status: 204 });
                }
                return new Response('not found', { status: 404 });
            },
        });
        const cfgDir = mkdtempSync(join(tmpdir(), 'supertask-wake-cfg-'));
        const cfgPath = join(cfgDir, 'supertask.json');
        writeFileSync(cfgPath, JSON.stringify({ dashboard: { enabled: true, port: server.port } }));
        try {
            const woke = await wakeGateway('cli:add', {
                env: { SUPERTASK_DB_PATH: '/tmp/isolated.db', SUPERTASK_CONFIG_PATH: cfgPath },
            });
            expect(woke).toBe(true);
            expect(receivedReasons).toEqual(['cli:add']);
        } finally {
            server.stop(true);
            rmSync(cfgDir, { recursive: true, force: true });
        }

        // 关闭后的端口静默返回 false，不抛错
        const unreachable = await wakeGateway('cli:add', {
            env: { SUPERTASK_CONFIG_PATH: '/nonexistent/missing.json' },
            fetchImpl: () => Promise.reject(new Error('ECONNREFUSED')),
        });
        expect(unreachable).toBe(false);
    });
});
