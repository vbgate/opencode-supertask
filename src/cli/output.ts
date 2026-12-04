import type { Task } from '@core/db/schema';
import { cliText, type CliLocale } from './i18n';

export interface OutputRenderOptions {
    json?: boolean;
    isTTY?: boolean;
    locale?: CliLocale;
    batchId?: string;
}

export interface TaskLogsPayload {
    taskId: number;
    runId: number | null;
    status: string | null;
    sessionId: string | null;
    totalLength: number;
    truncated: boolean;
    log: string;
}

export function shouldUseJson(options: { json?: boolean; isTTY?: boolean } = {}): boolean {
    const isTTY = options.isTTY ?? process.stdout.isTTY === true;
    return options.json === true || !isTTY;
}

function padCell(value: string, width: number): string {
    return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

function truncateLine(value: string, maxChars: number): string {
    const singleLine = value.replace(/\s+/g, ' ').trim();
    if (singleLine.length <= maxChars) return singleLine;
    return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function formatDateValue(value: Date | number | string | null | undefined): string {
    if (value == null) return '-';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '-';
    return date.toISOString().replace('T', ' ').slice(0, 19);
}

export function renderTaskStatus(
    stats: Record<string, number>,
    options: OutputRenderOptions = {},
): string {
    if (shouldUseJson(options)) return JSON.stringify(stats, null, 2);

    const locale = options.locale ?? 'zh-CN';
    const header = options.batchId
        ? cliText(locale, `任务统计（批次：${options.batchId}）`, `Task Status (batch: ${options.batchId})`)
        : cliText(locale, '任务统计', 'Task Status');

    const rows: Array<[string, number]> = [
        [cliText(locale, '总计', 'total'), stats.total ?? 0],
        [cliText(locale, '排队', 'pending'), stats.pending ?? 0],
        [cliText(locale, '运行中', 'running'), stats.running ?? 0],
        [cliText(locale, '已完成', 'done'), stats.done ?? 0],
        [cliText(locale, '失败待重试', 'failed'), stats.failed ?? 0],
        [cliText(locale, '死信', 'dead_letter'), stats.dead_letter ?? 0],
        [cliText(locale, '已取消', 'cancelled'), stats.cancelled ?? 0],
    ];

    const summary = rows.map(([label, count]) => `${label} ${count}`).join(' · ');
    return `${header}\n${summary}`;
}

export function renderTaskList(
    tasks: Task[],
    options: OutputRenderOptions = {},
): string {
    if (shouldUseJson(options)) return JSON.stringify(tasks, null, 2);

    const locale = options.locale ?? 'zh-CN';
    if (tasks.length === 0) {
        return cliText(locale, '暂无匹配的任务。', 'No matching tasks.');
    }

    const headers = locale === 'en'
        ? ['ID', 'STATUS', 'PRI', 'AGENT', 'BATCH', 'NAME']
        : ['ID', '状态', '优先级', 'Agent', '批次', '名称'];

    const rows = tasks.map((task) => [
        `#${task.id}`,
        task.status ?? 'pending',
        `U${task.urgency ?? 3}/I${task.importance ?? 3}`,
        truncateLine(task.agent, 18),
        task.batchId ? truncateLine(task.batchId, 18) : '-',
        truncateLine(task.name, 48),
    ]);

    const widths = headers.map((header, columnIndex) => Math.max(
        header.length,
        ...rows.map((row) => row[columnIndex].length),
    ));

    const formatRow = (columns: string[]) => columns
        .map((value, columnIndex) => (columnIndex === columns.length - 1 ? value : padCell(value, widths[columnIndex])))
        .join('  ');

    return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}

export function renderTaskDetail(
    task: Task,
    options: OutputRenderOptions = {},
): string {
    if (shouldUseJson(options)) return JSON.stringify(task, null, 2);

    const locale = options.locale ?? 'zh-CN';
    const model = task.model && task.model !== 'default'
        ? (task.variant ? `${task.model}#${task.variant}` : task.model)
        : (task.variant ? `default#${task.variant}` : 'default');
    const lines = [
        `#${task.id} ${task.name} [${task.status ?? 'pending'}]`,
        `${cliText(locale, 'Agent / 模型', 'Agent / Model')}: ${task.agent} / ${model}`,
        `${cliText(locale, '目录', 'Directory')}: ${task.cwd ?? '-'}`,
        `${cliText(locale, '优先级 / 重试', 'Priority / Retries')}: U${task.urgency ?? 3}/I${task.importance ?? 3} · ${task.retryCount ?? 0}/${task.maxRetries ?? 3}`,
        `${cliText(locale, '批次 / 依赖', 'Batch / Depends')}: ${task.batchId ?? '-'} / ${task.dependsOn != null ? `#${task.dependsOn}` : '-'}`,
        `${cliText(locale, '时间', 'Timing')}: ${cliText(locale, '创建', 'created')} ${formatDateValue(task.createdAt)} · ${cliText(locale, '开始', 'started')} ${formatDateValue(task.startedAt)} · ${cliText(locale, '结束', 'finished')} ${formatDateValue(task.finishedAt)}`,
        `${cliText(locale, '提示词', 'Prompt')}: ${truncateLine(task.prompt, 240)}`,
    ];

    if (task.resultLog) {
        const preview = task.resultLog.length > 600
            ? `…${task.resultLog.slice(-600)}`
            : task.resultLog;
        lines.push(`${cliText(locale, '结果日志尾部', 'Result log tail')}:\n${preview}`);
    }

    return lines.join('\n');
}

export function renderTaskLogs(
    payload: TaskLogsPayload,
    options: OutputRenderOptions = {},
): string {
    if (shouldUseJson(options)) return JSON.stringify(payload, null, 2);

    const locale = options.locale ?? 'zh-CN';
    const headerParts = [
        `task #${payload.taskId}`,
        payload.runId != null ? `run #${payload.runId}` : cliText(locale, '无执行记录', 'no run'),
        payload.status ?? 'unknown',
    ];
    if (payload.sessionId) headerParts.push(`session ${payload.sessionId}`);
    if (payload.truncated) headerParts.push(cliText(locale, '已截断', 'truncated'));

    const header = `=== ${headerParts.join(' · ')} ===`;
    if (!payload.log) {
        return `${header}\n${cliText(locale, '（暂无日志输出）', '(no log output yet)')}`;
    }
    return `${header}\n${payload.log}`;
}
