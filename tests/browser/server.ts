import { rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const databasePath = join(tmpdir(), `supertask-browser-${process.pid}.db`);
const configPath = join(tmpdir(), `supertask-browser-${process.pid}.json`);
process.env.SUPERTASK_DB_PATH = databasePath;
// 隔离 Gateway 配置，并预置不能被旧表单单位/步长表达的合法值（1.5 分钟、0.5 小时）。
process.env.SUPERTASK_CONFIG_PATH = configPath;
writeFileSync(configPath, JSON.stringify({
    configVersion: 2,
    worker: { taskTimeoutMs: 90_000 },
    watchdog: { cleanupIntervalMs: 1_800_000 },
}));

const [
    { dashboardApp },
    { closeDb },
    { TaskService },
    { TaskRunService },
    { TaskTemplateService },
    { initializeGatewayHealth },
] = await Promise.all([
    import('../../src/web/index'),
    import('../../src/core/db'),
    import('../../src/core/services/task.service'),
    import('../../src/core/services/task-run.service'),
    import('../../src/core/services/task-template.service'),
    import('../../src/gateway/health'),
]);

initializeGatewayHealth({
    workerPollIntervalMs: 1000,
    schedulerEnabled: true,
    schedulerCheckIntervalMs: 1000,
    watchdogCheckIntervalMs: 60_000,
    watchdogCleanupIntervalMs: 1_800_000,
});

const seededTask = await TaskService.add({
    name: 'Resumable run',
    agent: 'build',
    prompt: 'Verify authentication flow and export coverage report',
    cwd: tmpdir(),
    batchId: 'release-v2',
});
await TaskService.start(seededTask.id);
const seededRun = await TaskRunService.create({
    taskId: seededTask.id,
    model: 'openai/gpt-5',
    variant: 'high',
    status: 'running',
});
await TaskRunService.updateSessionId(seededRun.id, 'ses_browserSeed1');
const richLog = [
    JSON.stringify({
        type: 'supertask_command',
        executable: '/opt/opencode-v1/opencode',
        args: ['run', '--agent', 'build', '--format', 'json', 'seed'],
        cwd: '/tmp/browser project',
    }),
    JSON.stringify({
        type: 'tool_use',
        part: {
            id: 'call_1',
            type: 'tool',
            tool: 'read',
            state: {
                status: 'completed',
                input: { filePath: 'src/auth/session.ts' },
                time: { start: 1000, end: 1180 },
            },
        },
    }),
    JSON.stringify({
        type: 'step_finish',
        part: {
            type: 'step-finish',
            reason: 'stop',
            cost: 0.0042,
            tokens: { input: 640, output: 180, reasoning: 40, cache: { read: 120, write: 0 } },
        },
    }),
    JSON.stringify({
        type: 'text',
        part: { type: 'text', text: 'All authentication checks passed without regressions.' },
    }),
].join('\n');
await TaskRunService.done(seededRun.id, richLog);
await TaskService.done(seededTask.id, richLog);

await TaskService.add({
    name: 'Odd durations',
    agent: 'build',
    prompt: 'edit me',
    cwd: tmpdir(),
    retryBackoffMs: 12_345,
    timeoutMs: 1_250,
    dependsOn: seededTask.id,
    batchId: 'release-v2',
});

const failedTask = await TaskService.add({
    name: 'Deploy staging preview',
    agent: 'plan',
    prompt: 'Deploy preview environment and run smoke assertions',
    cwd: process.cwd(),
    maxRetries: 0,
});
await TaskService.start(failedTask.id);
const failedRun = await TaskRunService.create({
    taskId: failedTask.id,
    model: 'anthropic/claude-sonnet-4',
    status: 'running',
});
const errLog = [
    JSON.stringify({
        type: 'supertask_command',
        executable: '/opt/opencode-v2/opencode',
        args: [
            'run',
            '--standalone',
            '--agent',
            'plan',
            '--format',
            'json',
            '--title=Deploy staging preview and verify zero-downtime migration rollout',
            '-m',
            'anthropic/claude-sonnet-4#high',
            '--',
            'Deploy preview environment with full telemetry validation, verify database migrations, inspect staging rollout health probes across all regions, and run smoke assertions before reporting final status',
        ],
        cwd: '/Users/example/workspace/opencode-supertask/staging-preview-verification-long-path',
    }),
    JSON.stringify({
        type: 'tool_use',
        part: {
            id: 'call_err',
            type: 'tool',
            tool: 'bash',
            state: {
                status: 'error',
                input: { command: 'bun run deploy:staging' },
                error: 'Missing STAGING_TOKEN environment variable',
                time: { start: 2000, end: 2350 },
            },
        },
    }),
].join('\n');
await TaskRunService.fail(failedRun.id, errLog);
await TaskService.fail(failedTask.id, errLog);

await TaskTemplateService.create({
    name: 'Nightly regression sweep',
    agent: 'build',
    model: 'openai/gpt-5',
    prompt: 'Run full regression suite and summarize failures',
    cwd: process.cwd(),
    scheduleType: 'cron',
    cronExpr: '0 9 * * 1-5',
    maxInstances: 1,
});

// 第二份模板：已禁用，用于验证 Templates 页 Enabled/Disabled 筛选芯片与服务端搜索。
await TaskTemplateService.create({
    name: 'Weekly archive cleanup',
    agent: 'plan',
    model: 'anthropic/claude-sonnet-4',
    prompt: 'Archive old logs and clean up stale build artifacts',
    cwd: process.cwd(),
    scheduleType: 'recurring',
    intervalMs: 604_800_000,
    category: 'maintenance',
    batchId: 'housekeeping',
    enabled: false,
});

const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 4780,
    idleTimeout: 60,
    fetch: dashboardApp.fetch,
});

const shutdown = () => {
    server.stop(true);
    closeDb();
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${databasePath}${suffix}`, { force: true });
    rmSync(configPath, { force: true });
    process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
