// 任务服务层
// 封装所有任务相关的 CRUD 操作

import type { Database } from 'bun:sqlite';
import { db, getSqlite, schema } from '@core/db';
import { eq, and, desc, asc, sql, isNull, or, type SQL } from 'drizzle-orm';
import type { Task, NewTask, TaskStatus } from '@core/db/schema';
import { computeBackoff } from '@core/backoff';
import { validateTaskWorkingDirectory } from '@core/task-working-directory';
import {
    normalizeTaskBatchId,
    TASK_BATCH_TRIM_CHARACTERS,
} from '@core/task-batch';
import { normalizeModelVariant } from '@core/model-variant';
import { normalizeTaskMetadata } from '@core/metadata';

const { tasks, taskRuns } = schema;
let cleanupInvocation = 0;

export interface TaskProjectSummary {
    cwd: string;
    total: number;
    pending: number;
    running: number;
    failed: number;
    done: number;
    lastCreatedAt: number | null;
}

export interface DashboardStatusStats {
    total: number;
    pending: number;
    running: number;
    activeExecution: number;
    done: number;
    failed: number;
    dead_letter: number;
    cancelled: number;
}

export interface DashboardProjectSummary extends TaskProjectSummary {
    deadLetter: number;
    cancelled: number;
    done7d: number;
    failed7d: number;
    avgDurationMs7d: number | null;
}

export interface DashboardOverview {
    global: DashboardStatusStats;
    scoped: DashboardStatusStats;
    projects: DashboardProjectSummary[];
    hasLegacyCwd: boolean;
    legacyTaskCount: number;
}

export interface TaskCompactRow extends Omit<Task, 'resultLog'> {
    resultLog: string | null;
    hasResultLog: boolean;
    resultLogPreview: string | null;
}

export interface TaskListOptions {
    status?: TaskStatus;
    activeExecution?: boolean;
    batchId?: string;
    category?: string;
    agent?: string;
    templateId?: number;
    search?: string;
    cwd?: string;
    legacyCwd?: boolean;
    excludeResultLog?: boolean;
    limit?: number;
    offset?: number;
}

export interface EditableTaskUpdate {
    name?: string;
    agent?: string;
    model?: string;
    variant?: string | null;
    prompt?: string;
    category?: string;
    importance?: number;
    urgency?: number;
    batchId?: string | null;
    maxRetries?: number;
    retryBackoffMs?: number;
    timeoutMs?: number | null;
    metadata?: string | null;
}

export interface TaskCloneOverrides extends EditableTaskUpdate {
    cwd?: string | null;
    dependsOn?: number | null;
}

export interface BatchCancelResult {
    cancelledIds: number[];
    skippedIds: number[];
    cancelledCount: number;
}

export interface BatchDeleteConflict {
    id: number;
    reason: string;
}

export interface BatchDeleteResult {
    deletedIds: number[];
    notFoundIds: number[];
    conflicts: BatchDeleteConflict[];
    deletedCount: number;
}

interface TaskQueueScope {
    cwd?: string;
    excludedBatchIds?: string[];
}

export class TaskDeletionConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'TaskDeletionConflictError';
    }
}

export function validateIntegerField(
    name: string,
    value: number | null | undefined,
    min: number,
    max: number,
): void {
    if (value === undefined || value === null) return;
    if (!Number.isInteger(value) || value < min || value > max) {
        throw new Error(`${name} 必须是 ${min} 到 ${max} 之间的整数`);
    }
}

export function validateCommonTaskFields(data: {
    name: string;
    agent: string;
    prompt: string;
    cwd?: string | null;
    importance?: number | null;
    urgency?: number | null;
    maxRetries?: number | null;
    retryBackoffMs?: number | null;
    timeoutMs?: number | null;
}): void {
    if (!data.name.trim()) throw new Error('name 不能为空');
    if (!data.agent.trim()) throw new Error('agent 不能为空');
    if (!data.prompt.trim()) throw new Error('prompt 不能为空');
    validateTaskWorkingDirectory(data.cwd);
    validateIntegerField('importance', data.importance, 1, 5);
    validateIntegerField('urgency', data.urgency, 1, 5);
    validateIntegerField('maxRetries', data.maxRetries, 0, 1000);
    validateIntegerField('retryBackoffMs', data.retryBackoffMs, 0, 86_400_000);
    validateIntegerField('timeoutMs', data.timeoutMs, 1000, 604_800_000);
}

function escapeLikePattern(value: string): string {
    return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function hasNoExecutableDependents() {
    return sql`NOT EXISTS (
        SELECT 1 FROM tasks AS dependent_task
        WHERE dependent_task.depends_on = ${tasks.id}
          AND dependent_task.status IN ('pending', 'running', 'failed', 'dead_letter')
    )`;
}

function hasViableDependency() {
    return or(
        isNull(tasks.dependsOn),
        sql`EXISTS (
            SELECT 1 FROM tasks AS dependency_task
            WHERE dependency_task.id = ${tasks.dependsOn}
              AND dependency_task.cwd IS ${tasks.cwd}
              AND (
                  dependency_task.status IN ('pending', 'running', 'done')
                  OR (
                      dependency_task.status = 'failed'
                      AND dependency_task.retry_count <= dependency_task.max_retries
                  )
              )
        )`,
    );
}

function blockedDependentsOf(prerequisiteId: number) {
    return sql`${tasks.id} IN (
        WITH RECURSIVE blocked_task(id) AS (
            SELECT direct_dependent.id
            FROM tasks AS direct_dependent
            WHERE direct_dependent.depends_on = ${prerequisiteId}
              AND direct_dependent.status IN ('pending', 'failed')
              AND EXISTS (
                  SELECT 1 FROM tasks AS prerequisite
                  WHERE prerequisite.id = ${prerequisiteId}
                    AND prerequisite.status IN ('dead_letter', 'cancelled')
              )
            UNION
            SELECT descendant.id
            FROM tasks AS descendant
            INNER JOIN blocked_task ON descendant.depends_on = blocked_task.id
            WHERE descendant.status IN ('pending', 'failed')
        )
        SELECT id FROM blocked_task
    )`;
}

/** 未记录项目目录的旧任务。OR 必须自带括号：drizzle 的 and() 不会包裹原始 SQL 片段。 */
function legacyCwdCondition(): SQL {
    return sql`(${tasks.cwd} IS NULL OR trim(${tasks.cwd}) = '')`;
}

/**
 * TASK_BATCH_TRIM_CHARACTERS 全部 25 个 ECMAScript 空白字符按 Unicode 码点合并后的 10 个半开区间 [lo, hi)。
 * 任何首字符属于空白集合的字符串都必然落入其一，且每段均精准命中 tasks_batch_status_idx 窄范围扫描。
 */
const LEADING_BATCH_WHITESPACE_RANGES: ReadonlyArray<readonly [string, string]> = [
    ['\t', '\x0e'],       // U+0009..U+000D (\t \n \v \f \r)
    [' ', '!'],           // U+0020
    ['\u00a0', '\u00a1'], // U+00A0
    ['\u1680', '\u1681'], // U+1680
    ['\u2000', '\u200b'], // U+2000..U+200A
    ['\u2028', '\u202a'], // U+2028..U+2029
    ['\u202f', '\u2030'], // U+202F
    ['\u205f', '\u2060'], // U+205F
    ['\u3000', '\u3001'], // U+3000
    ['\ufeff', '\uff00'], // U+FEFF
];

const sqliteUtf8EncodingCache = new WeakMap<Database, boolean>();

function isUtf8SqliteDatabase(sqlite: Database): boolean {
    const cached = sqliteUtf8EncodingCache.get(sqlite);
    if (cached !== undefined) return cached;
    const row = sqlite.query('PRAGMA encoding').get() as { encoding?: string } | null;
    const isUtf8 = (row?.encoding ?? 'UTF-8').toUpperCase() === 'UTF-8';
    sqliteUtf8EncodingCache.set(sqlite, isUtf8);
    return isUtf8;
}

/**
 * 兼顾索引性能与历史未规范空白 batch_id 兼容：
 * 等值分支直接命中 tasks_batch_status_idx(batch_id, status)；
 * UTF-8 数据库（默认）将遗留带尾随/前导空白分支拆为精确前缀与空白码点区间，全走覆盖索引极窄范围点查；
 * UTF-16LE/BE 数据库因 BINARY 字节序不同于码点序，自动回退安全覆盖索引扫描，杜绝漏匹配。
 */
export function batchIdMatchCondition(normalizedBatchId: string): SQL {
    if (!isUtf8SqliteDatabase(getSqlite())) {
        return sql`${tasks.id} IN (
            SELECT batch_exact.id FROM tasks AS batch_exact
            WHERE batch_exact.batch_id = ${normalizedBatchId}
            UNION ALL
            SELECT batch_legacy.id FROM tasks AS batch_legacy
            WHERE batch_legacy.batch_id IS NOT NULL
              AND batch_legacy.batch_id <> ${normalizedBatchId}
              AND length(batch_legacy.batch_id) > length(${normalizedBatchId})
              AND trim(batch_legacy.batch_id, ${TASK_BATCH_TRIM_CHARACTERS}) = ${normalizedBatchId}
        )`;
    }

    const trailingAsciiUpper = `${normalizedBatchId}!`;
    const trailingUnicodeLower = `${normalizedBatchId}\u00a0`;
    const trailingUnicodeUpper = `${normalizedBatchId}\uff00`;

    const branches: SQL[] = [
        sql`SELECT batch_exact.id FROM tasks AS batch_exact WHERE batch_exact.batch_id = ${normalizedBatchId}`,
        sql`SELECT batch_trail_ascii.id FROM tasks AS batch_trail_ascii
            WHERE batch_trail_ascii.batch_id > ${normalizedBatchId}
              AND batch_trail_ascii.batch_id < ${trailingAsciiUpper}
              AND trim(batch_trail_ascii.batch_id, ${TASK_BATCH_TRIM_CHARACTERS}) = ${normalizedBatchId}`,
        sql`SELECT batch_trail_uni.id FROM tasks AS batch_trail_uni
            WHERE batch_trail_uni.batch_id >= ${trailingUnicodeLower}
              AND batch_trail_uni.batch_id < ${trailingUnicodeUpper}
              AND trim(batch_trail_uni.batch_id, ${TASK_BATCH_TRIM_CHARACTERS}) = ${normalizedBatchId}`,
    ];
    for (const [lower, upper] of LEADING_BATCH_WHITESPACE_RANGES) {
        branches.push(sql`SELECT batch_lead.id FROM tasks AS batch_lead
            WHERE batch_lead.batch_id >= ${lower}
              AND batch_lead.batch_id < ${upper}
              AND trim(batch_lead.batch_id, ${TASK_BATCH_TRIM_CHARACTERS}) = ${normalizedBatchId}`);
    }
    return sql`${tasks.id} IN (${sql.join(branches, sql` UNION ALL `)})`;
}

function activeExecutionCondition(): SQL {
    return sql`${tasks.id} IN (
        SELECT active_task.id FROM tasks AS active_task
        WHERE active_task.status = 'running'
        UNION
        SELECT active_run.task_id FROM task_runs AS active_run
        WHERE active_run.status = 'running'
    )`;
}

function emptyDashboardStats(): DashboardStatusStats {
    return {
        total: 0,
        pending: 0,
        running: 0,
        activeExecution: 0,
        done: 0,
        failed: 0,
        dead_letter: 0,
        cancelled: 0,
    };
}

/** retry_after 用 COALESCE 而非 `IS NULL OR`：OR 会让 SQLite 走 MULTI-INDEX OR 后整批排序，无法沿 tasks_dispatch_order_idx 早停。 */
function buildNextCandidateSql(hasCwdScope: boolean): string {
    const cwdClause = hasCwdScope ? 'AND t.cwd = ?' : '';
    return `
        WITH
        active_run_tasks(task_id) AS MATERIALIZED (
            SELECT DISTINCT task_id
            FROM task_runs
            WHERE status = 'running'
        ),
        active_batches(batch_id) AS MATERIALIZED (
            SELECT trim(batch_id, ?) AS batch_id
            FROM tasks
            WHERE status = 'running'
              AND batch_id IS NOT NULL
              AND trim(batch_id, ?) <> ''
            UNION
            SELECT trim(t.batch_id, ?) AS batch_id
            FROM tasks AS t
            INNER JOIN active_run_tasks AS art ON t.id = art.task_id
            WHERE t.batch_id IS NOT NULL
              AND trim(t.batch_id, ?) <> ''
            UNION
            SELECT value AS batch_id FROM json_each(?)
        )
        SELECT id FROM (
            SELECT id, urgency, importance, created_at FROM (
                SELECT t.id, t.urgency, t.importance, t.created_at
                FROM tasks AS t
                WHERE t.status = 'pending'
                  AND COALESCE(t.retry_after, 0) <= ?
                  ${cwdClause}
                  AND (
                      t.depends_on IS NULL
                      OR EXISTS (
                          SELECT 1 FROM tasks AS dep
                          WHERE dep.id = t.depends_on
                            AND dep.status = 'done'
                            AND dep.cwd IS t.cwd
                      )
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM active_run_tasks AS art
                      WHERE art.task_id = t.id
                  )
                  AND (
                      t.batch_id IS NULL
                      OR trim(t.batch_id, ?) = ''
                      OR NOT EXISTS (
                          SELECT 1 FROM active_batches AS ab
                          WHERE ab.batch_id = trim(t.batch_id, ?)
                      )
                  )
                ORDER BY t.urgency DESC, t.importance DESC, t.created_at ASC, t.id ASC
                LIMIT 1
            )
            UNION ALL
            SELECT id, urgency, importance, created_at FROM (
                SELECT t.id, t.urgency, t.importance, t.created_at
                FROM tasks AS t
                WHERE t.status = 'failed'
                  AND t.retry_count <= t.max_retries
                  AND COALESCE(t.retry_after, 0) <= ?
                  ${cwdClause}
                  AND (
                      t.depends_on IS NULL
                      OR EXISTS (
                          SELECT 1 FROM tasks AS dep
                          WHERE dep.id = t.depends_on
                            AND dep.status = 'done'
                            AND dep.cwd IS t.cwd
                      )
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM active_run_tasks AS art
                      WHERE art.task_id = t.id
                  )
                  AND (
                      t.batch_id IS NULL
                      OR trim(t.batch_id, ?) = ''
                      OR NOT EXISTS (
                          SELECT 1 FROM active_batches AS ab
                          WHERE ab.batch_id = trim(t.batch_id, ?)
                      )
                  )
                ORDER BY t.urgency DESC, t.importance DESC, t.created_at ASC, t.id ASC
                LIMIT 1
            )
        )
        ORDER BY urgency DESC, importance DESC, created_at ASC, id ASC
        LIMIT 1
    `;
}

const COUNT_RUNNING_UNSCOPED_SQL = `
    SELECT
        (SELECT count(*) FROM tasks WHERE status = 'running')
        + (
            SELECT count(DISTINCT r.task_id)
            FROM task_runs AS r
            INNER JOIN tasks AS t ON t.id = r.task_id
            WHERE r.status = 'running' AND (t.status IS NULL OR t.status <> 'running')
        ) AS count
`;

const COUNT_RUNNING_BY_CWD_SQL = `
    SELECT
        (SELECT count(*) FROM tasks WHERE status = 'running' AND cwd = ?)
        + (
            SELECT count(DISTINCT r.task_id)
            FROM task_runs AS r
            INNER JOIN tasks AS t ON t.id = r.task_id
            WHERE r.status = 'running' AND (t.status IS NULL OR t.status <> 'running') AND t.cwd = ?
        ) AS count
`;

const COUNT_RUNNING_LEGACY_CWD_SQL = `
    SELECT
        (SELECT count(*) FROM tasks WHERE status = 'running' AND (cwd IS NULL OR trim(cwd) = ''))
        + (
            SELECT count(DISTINCT r.task_id)
            FROM task_runs AS r
            INNER JOIN tasks AS t ON t.id = r.task_id
            WHERE r.status = 'running'
              AND (t.status IS NULL OR t.status <> 'running')
              AND (t.cwd IS NULL OR trim(t.cwd) = '')
        ) AS count
`;

function buildCountRunningByBatchSql(cwdMode: 'none' | 'exact' | 'legacy'): string {
    const taskCwdClause = cwdMode === 'exact'
        ? 'AND cwd = ?'
        : cwdMode === 'legacy'
            ? "AND (cwd IS NULL OR trim(cwd) = '')"
            : '';
    const joinedCwdClause = cwdMode === 'exact'
        ? 'AND t.cwd = ?'
        : cwdMode === 'legacy'
            ? "AND (t.cwd IS NULL OR trim(t.cwd) = '')"
            : '';
    return `
        SELECT
            (
                SELECT count(*)
                FROM tasks
                WHERE status = 'running'
                  AND batch_id IS NOT NULL
                  AND batch_id > ''
                  AND trim(batch_id, ?) = ?
                  ${taskCwdClause}
            )
            + (
                SELECT count(DISTINCT r.task_id)
                FROM task_runs AS r
                INNER JOIN tasks AS t ON t.id = r.task_id
                WHERE r.status = 'running'
                  AND (t.status IS NULL OR t.status <> 'running')
                  AND t.batch_id IS NOT NULL
                  AND t.batch_id > ''
                  AND trim(t.batch_id, ?) = ?
                  ${joinedCwdClause}
            ) AS count
    `;
}

const COUNT_RUNNING_BY_BATCH_GLOBAL_SQL = buildCountRunningByBatchSql('none');
const COUNT_RUNNING_BY_BATCH_CWD_SQL = buildCountRunningByBatchSql('exact');
const COUNT_RUNNING_BY_BATCH_LEGACY_CWD_SQL = buildCountRunningByBatchSql('legacy');

const DASHBOARD_OVERVIEW_BY_STATUS_SQL = `
    SELECT
        t.cwd AS project_cwd,
        t.status AS task_status,
        COUNT(*) AS status_count,
        MAX(t.created_at) AS last_created_at,
        MAX(t.id) AS last_task_id,
        SUM(CASE WHEN t.status = 'done' AND t.finished_at IS NOT NULL AND t.finished_at >= ? THEN 1 ELSE 0 END) AS done_7d,
        SUM(CASE WHEN t.status IN ('failed', 'dead_letter') AND t.finished_at IS NOT NULL AND t.finished_at >= ? THEN 1 ELSE 0 END) AS failed_7d,
        SUM(CASE WHEN t.status = 'done' AND t.started_at IS NOT NULL AND t.finished_at IS NOT NULL AND t.finished_at >= ? AND t.finished_at >= t.started_at THEN (t.finished_at - t.started_at) * 1000.0 ELSE 0 END) AS duration_sum_ms_7d,
        SUM(CASE WHEN t.status = 'done' AND t.started_at IS NOT NULL AND t.finished_at IS NOT NULL AND t.finished_at >= ? AND t.finished_at >= t.started_at THEN 1 ELSE 0 END) AS duration_count_7d,
        MIN(CASE WHEN t.status IN ('done', 'failed', 'dead_letter') AND t.finished_at IS NOT NULL AND t.finished_at >= ? THEN t.finished_at END) AS min_finished_7d
    FROM tasks AS t
    GROUP BY t.cwd, t.status
`;

const DASHBOARD_OVERVIEW_EXTRA_ACTIVE_RUNS_SQL = `
    SELECT
        t.cwd AS project_cwd,
        COUNT(DISTINCT r.task_id) AS extra_active
    FROM task_runs AS r
    INNER JOIN tasks AS t ON t.id = r.task_id
    WHERE r.status = 'running'
      AND (t.status IS NULL OR t.status <> 'running')
    GROUP BY t.cwd
`;

interface DashboardOverviewSnapshot {
    dataVersion: number;
    totalChanges: number;
    writeEpoch: number;
    computedCutoff7dSec: number;
    next7dExpirySec: number | null;
    global: DashboardStatusStats;
    legacyStats: DashboardStatusStats;
    hasLegacyCwd: boolean;
    legacyTaskCount: number;
    byCwdStats: Map<string, DashboardStatusStats>;
    sortedProjects: DashboardProjectSummary[];
}

const dashboardOverviewCache = new WeakMap<Database, {
    writeEpoch: number;
    snapshot: DashboardOverviewSnapshot | null;
}>();

export function invalidateDashboardOverviewCache(sqlite: Database): void {
    const entry = dashboardOverviewCache.get(sqlite);
    if (entry) {
        entry.writeEpoch += 1;
        entry.snapshot = null;
    } else {
        dashboardOverviewCache.set(sqlite, { writeEpoch: 1, snapshot: null });
    }
}

function readSqliteMutationStamp(sqlite: Database): { dataVersion: number; totalChanges: number } {
    const dataVersionRow = sqlite.query('PRAGMA data_version').get() as { data_version?: number } | null;
    const totalChangesRow = sqlite.query('SELECT total_changes() AS changes').get() as { changes?: number } | null;
    return {
        dataVersion: Number(dataVersionRow?.data_version ?? 0),
        totalChanges: Number(totalChangesRow?.changes ?? 0),
    };
}

function cloneDashboardStats(stats: DashboardStatusStats): DashboardStatusStats {
    return { ...stats };
}

const NEXT_CANDIDATE_GLOBAL_SQL = buildNextCandidateSql(false);
const NEXT_CANDIDATE_SCOPED_SQL = buildNextCandidateSql(true);

type DrizzleTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export class TaskService {
    private static buildScopeWhere(scope?: { cwd?: string }) {
        const conditions: Array<ReturnType<typeof eq>> = [];
        if (scope?.cwd !== undefined) {
            conditions.push(eq(tasks.cwd, scope.cwd));
        }
        return conditions;
    }

    private static cascadeDeadLetterDependents(
        tx: DrizzleTx,
        prerequisiteId: number,
        finishedAt: Date,
    ): Task[] {
        return tx.update(tasks)
            .set({
                status: 'dead_letter',
                finishedAt,
                retryAfter: null,
                resultLog: `依赖任务 #${prerequisiteId} 已进入不可恢复终态`,
            })
            .where(blockedDependentsOf(prerequisiteId))
            .returning()
            .all();
    }

    private static findNextCandidateId(scope: TaskQueueScope): number | null {
        const sqlite = getSqlite();
        const nowMs = Date.now();
        const excludedBatchIds = [...new Set((scope.excludedBatchIds ?? [])
            .map((batchId) => normalizeTaskBatchId(batchId))
            .filter((batchId): batchId is string => Boolean(batchId)))];
        const excludedJson = JSON.stringify(excludedBatchIds);
        const trimChars = TASK_BATCH_TRIM_CHARACTERS;

        const row = scope.cwd !== undefined
            ? sqlite.query(NEXT_CANDIDATE_SCOPED_SQL).get(
                trimChars,
                trimChars,
                trimChars,
                trimChars,
                excludedJson,
                nowMs,
                scope.cwd,
                trimChars,
                trimChars,
                nowMs,
                scope.cwd,
                trimChars,
                trimChars,
            ) as { id: number } | null
            : sqlite.query(NEXT_CANDIDATE_GLOBAL_SQL).get(
                trimChars,
                trimChars,
                trimChars,
                trimChars,
                excludedJson,
                nowMs,
                trimChars,
                trimChars,
                nowMs,
                trimChars,
                trimChars,
            ) as { id: number } | null;

        return row ? Number(row.id) : null;
    }

    private static buildListConditions(options: TaskListOptions): SQL[] {
        const conditions: SQL[] = [];
        if (options.activeExecution) {
            conditions.push(activeExecutionCondition());
        } else if (options.status) {
            conditions.push(eq(tasks.status, options.status));
        }
        if (options.batchId !== undefined) {
            const batchId = normalizeTaskBatchId(options.batchId);
            conditions.push(batchId ? batchIdMatchCondition(batchId) : sql`0`);
        }
        if (options.category) {
            conditions.push(eq(tasks.category, options.category));
        }
        if (options.agent) {
            conditions.push(eq(tasks.agent, options.agent));
        }
        if (options.templateId !== undefined) {
            conditions.push(eq(tasks.templateId, options.templateId));
        }
        if (options.legacyCwd) {
            conditions.push(legacyCwdCondition());
        } else if (options.cwd !== undefined) {
            conditions.push(eq(tasks.cwd, options.cwd));
        }
        if (options.search !== undefined) {
            const trimmed = options.search.trim();
            if (trimmed.length > 0) {
                const escaped = `%${escapeLikePattern(trimmed)}%`;
                const idMatch = /^#?(\d+)$/.exec(trimmed);
                if (idMatch) {
                    const numericId = Number(idMatch[1]);
                    conditions.push(sql`(
                        ${tasks.id} = ${numericId}
                        OR ${tasks.name} LIKE ${escaped} ESCAPE '\\'
                        OR ${tasks.prompt} LIKE ${escaped} ESCAPE '\\'
                        OR ${tasks.batchId} LIKE ${escaped} ESCAPE '\\'
                    )`);
                } else {
                    conditions.push(sql`(
                        ${tasks.name} LIKE ${escaped} ESCAPE '\\'
                        OR ${tasks.prompt} LIKE ${escaped} ESCAPE '\\'
                        OR ${tasks.batchId} LIKE ${escaped} ESCAPE '\\'
                        OR CAST(${tasks.id} AS TEXT) LIKE ${escaped} ESCAPE '\\'
                    )`);
                }
            }
        }
        return conditions;
    }

    static async add(data: NewTask): Promise<Task> {
        const normalizedData = {
            ...data,
            batchId: normalizeTaskBatchId(data.batchId),
            variant: normalizeModelVariant(data.variant),
            metadata: normalizeTaskMetadata(data.metadata) ?? null,
        };
        this.validateNewTask(normalizedData);
        return db.transaction((tx) => {
            if (normalizedData.dependsOn != null) {
                const dependency = tx
                    .select({
                        id: tasks.id,
                        cwd: tasks.cwd,
                        status: tasks.status,
                        retryCount: tasks.retryCount,
                        maxRetries: tasks.maxRetries,
                    })
                    .from(tasks)
                    .where(eq(tasks.id, normalizedData.dependsOn))
                    .get();
                if (!dependency) {
                    throw new Error(`dependsOn 指向的任务 #${normalizedData.dependsOn} 不存在`);
                }
                if ((dependency.cwd ?? null) !== (normalizedData.cwd ?? null)) {
                    throw new Error('dependsOn 必须指向同一 cwd 的任务');
                }
                const dependencyIsRecoverable = dependency.status === 'pending'
                    || dependency.status === 'running'
                    || dependency.status === 'done'
                    || (
                        dependency.status === 'failed'
                        && (dependency.retryCount ?? 0) <= (dependency.maxRetries ?? 3)
                    );
                if (!dependencyIsRecoverable) {
                    throw new Error(`dependsOn 指向的任务 #${normalizedData.dependsOn} 已进入不可恢复终态`);
                }
            }
            return tx.insert(tasks).values(normalizedData).returning().get();
        }, { behavior: 'immediate' });
    }

    static async clone(
        id: number,
        overrides: TaskCloneOverrides = {},
        scope: { cwd?: string } = {},
    ): Promise<Task | null> {
        const original = await this.getById(id, scope);
        if (!original) return null;

        return this.add({
            name: overrides.name ?? original.name,
            agent: overrides.agent ?? original.agent,
            model: overrides.model ?? original.model ?? 'default',
            variant: overrides.variant === undefined ? original.variant : overrides.variant,
            prompt: overrides.prompt ?? original.prompt,
            cwd: overrides.cwd === undefined ? original.cwd : overrides.cwd,
            category: overrides.category ?? original.category ?? 'general',
            importance: overrides.importance ?? original.importance ?? 3,
            urgency: overrides.urgency ?? original.urgency ?? 3,
            batchId: overrides.batchId === undefined ? original.batchId : overrides.batchId,
            dependsOn: overrides.dependsOn === undefined ? null : overrides.dependsOn,
            maxRetries: overrides.maxRetries ?? original.maxRetries ?? 3,
            retryBackoffMs: overrides.retryBackoffMs ?? original.retryBackoffMs ?? 30000,
            timeoutMs: overrides.timeoutMs === undefined ? original.timeoutMs : overrides.timeoutMs,
            metadata: overrides.metadata === undefined ? original.metadata : overrides.metadata,
        });
    }

    static async update(
        id: number,
        data: EditableTaskUpdate,
        scope: {
            cwd?: string;
            onExhaustedDeadLetter?: (task: Task) => void;
            onCascadedDeadLetter?: (cascaded: Task[]) => void;
        } = {},
    ): Promise<Task | null> {
        if (Object.keys(data).length === 0) throw new Error('至少提供一个要修改的字段');
        const normalizedData: EditableTaskUpdate = {
            ...data,
            ...(data.batchId === undefined
                ? {}
                : { batchId: normalizeTaskBatchId(data.batchId) ?? null }),
            ...(data.variant === undefined
                ? {}
                : { variant: normalizeModelVariant(data.variant) ?? null }),
            ...(data.metadata === undefined
                ? {}
                : { metadata: normalizeTaskMetadata(data.metadata) ?? null }),
        };
        let cascaded: Task[] = [];
        let exhaustedTask: Task | null = null;
        const result = db.transaction((tx) => {
            const task = tx.select().from(tasks).where(and(
                eq(tasks.id, id),
                sql`${tasks.status} IN ('pending', 'failed', 'dead_letter')`,
                ...this.buildScopeWhere(scope),
            )).get();
            if (!task) return null;

            this.validateNewTask({
                name: normalizedData.name ?? task.name,
                agent: normalizedData.agent ?? task.agent,
                model: normalizedData.model ?? task.model,
                variant: normalizedData.variant === undefined ? task.variant : normalizedData.variant,
                prompt: normalizedData.prompt ?? task.prompt,
                cwd: task.cwd,
                category: normalizedData.category ?? task.category,
                importance: normalizedData.importance ?? task.importance,
                urgency: normalizedData.urgency ?? task.urgency,
                batchId: normalizedData.batchId === undefined ? task.batchId : normalizedData.batchId,
                maxRetries: normalizedData.maxRetries ?? task.maxRetries,
                retryBackoffMs: normalizedData.retryBackoffMs ?? task.retryBackoffMs,
                timeoutMs: normalizedData.timeoutMs === undefined ? task.timeoutMs : normalizedData.timeoutMs,
                dependsOn: task.dependsOn,
            });
            const maxRetries = normalizedData.maxRetries ?? task.maxRetries ?? 3;
            // Watchdog/停机恢复会把已失败过的任务放回 pending 且保留 retryCount；降低预算后同样视为耗尽。
            const exhausted = (task.status === 'failed' || task.status === 'pending')
                && (task.retryCount ?? 0) > maxRetries;
            const finishedAt = exhausted ? new Date() : undefined;
            const updated = tx.update(tasks).set({
                ...normalizedData,
                ...(exhausted ? {
                    status: 'dead_letter',
                    finishedAt,
                    retryAfter: null,
                } : {}),
            }).where(eq(tasks.id, id)).returning().get() ?? null;
            if (exhausted && updated && finishedAt) {
                exhaustedTask = updated;
                cascaded = this.cascadeDeadLetterDependents(tx, id, finishedAt);
            }
            return updated;
        }, { behavior: 'immediate' });
        if (exhaustedTask) scope.onExhaustedDeadLetter?.(exhaustedTask);
        if (cascaded.length > 0) scope.onCascadedDeadLetter?.(cascaded);
        return result;
    }

    private static validateNewTask(data: NewTask): void {
        validateCommonTaskFields(data);
        validateIntegerField('dependsOn', data.dependsOn, 1, Number.MAX_SAFE_INTEGER);
    }

    static async next(scope: TaskQueueScope = {}): Promise<Task | null> {
        return db.transaction((tx) => {
            const candidateId = this.findNextCandidateId(scope);
            if (candidateId === null) return null;
            return tx.select().from(tasks).where(eq(tasks.id, candidateId)).get() ?? null;
        }, { behavior: 'deferred' });
    }

    static async claimNext(scope: TaskQueueScope = {}): Promise<Task | null> {
        return db.transaction((tx) => {
            const candidateId = this.findNextCandidateId(scope);
            if (candidateId === null) return null;

            return tx
                .update(tasks)
                .set({
                    status: 'running',
                    startedAt: new Date(),
                    finishedAt: null,
                })
                .where(eq(tasks.id, candidateId))
                .returning()
                .get() ?? null;
        }, { behavior: 'immediate' });
    }

    static async countRunning(
        scope: { cwd?: string; legacyCwd?: boolean; batchId?: string } = {},
    ): Promise<number> {
        const sqlite = getSqlite();
        if (scope.batchId !== undefined) {
            const batchId = normalizeTaskBatchId(scope.batchId);
            if (!batchId) return 0;
            const trimChars = TASK_BATCH_TRIM_CHARACTERS;
            if (scope.legacyCwd) {
                const row = sqlite.query(COUNT_RUNNING_BY_BATCH_LEGACY_CWD_SQL).get(
                    trimChars,
                    batchId,
                    trimChars,
                    batchId,
                ) as { count: number } | null;
                return Number(row?.count ?? 0);
            }
            if (scope.cwd !== undefined) {
                const row = sqlite.query(COUNT_RUNNING_BY_BATCH_CWD_SQL).get(
                    trimChars,
                    batchId,
                    scope.cwd,
                    trimChars,
                    batchId,
                    scope.cwd,
                ) as { count: number } | null;
                return Number(row?.count ?? 0);
            }
            const row = sqlite.query(COUNT_RUNNING_BY_BATCH_GLOBAL_SQL).get(
                trimChars,
                batchId,
                trimChars,
                batchId,
            ) as { count: number } | null;
            return Number(row?.count ?? 0);
        }

        if (scope.legacyCwd) {
            const row = sqlite.query(COUNT_RUNNING_LEGACY_CWD_SQL).get() as { count: number } | null;
            return Number(row?.count ?? 0);
        }
        if (scope.cwd !== undefined) {
            const row = sqlite.query(COUNT_RUNNING_BY_CWD_SQL).get(scope.cwd, scope.cwd) as { count: number } | null;
            return Number(row?.count ?? 0);
        }
        const row = sqlite.query(COUNT_RUNNING_UNSCOPED_SQL).get() as { count: number } | null;
        return Number(row?.count ?? 0);
    }

    static async start(id: number, scope: { cwd?: string } = {}): Promise<Task | null> {
        const conditions = [
            eq(tasks.id, id),
            or(
                eq(tasks.status, 'pending'),
                and(
                    eq(tasks.status, 'failed'),
                    sql`${tasks.retryCount} <= ${tasks.maxRetries}`,
                ),
            ),
            ...this.buildScopeWhere(scope),
        ];
        const result = await db
            .update(tasks)
            .set({
                status: 'running',
                startedAt: new Date(),
                finishedAt: null,
            })
            .where(and(...conditions))
            .returning();
        return result[0] || null;
    }

    static async done(
        id: number,
        log?: string,
        scope: { cwd?: string } = {},
    ): Promise<Task | null> {
        const conditions = [
            eq(tasks.id, id),
            eq(tasks.status, 'running'),
            ...this.buildScopeWhere(scope),
        ];
        const result = await db
            .update(tasks)
            .set({
                status: 'done',
                finishedAt: new Date(),
                resultLog: log,
                retryAfter: null,
            })
            .where(and(...conditions))
            .returning();
        return result[0] || null;
    }

    static async fail(
        id: number,
        log?: string,
        scope: { cwd?: string } = {},
        options?: { setDeadLetter?: boolean; retryAfterMs?: number },
    ): Promise<Task | null> {
        return db.transaction((tx) => {
            const current = tx
                .select()
                .from(tasks)
                .where(and(
                    eq(tasks.id, id),
                    eq(tasks.status, 'running'),
                    ...this.buildScopeWhere(scope),
                ))
                .get();
            if (!current) return null;

            const newRetryCount = (current.retryCount ?? 0) + 1;
            const maxRetries = current.maxRetries ?? 3;
            const isDeadLetter = options?.setDeadLetter ?? newRetryCount > maxRetries;
            const finishedAt = new Date();
            const failed = tx
                .update(tasks)
                .set({
                    status: isDeadLetter ? 'dead_letter' : 'failed',
                    finishedAt,
                    resultLog: log,
                    retryCount: newRetryCount,
                    retryAfter: isDeadLetter
                        ? null
                        : (options?.retryAfterMs ?? Date.now() + computeBackoff(
                            newRetryCount,
                            current.retryBackoffMs ?? 30000,
                        )),
                })
                .where(and(eq(tasks.id, id), eq(tasks.status, 'running')))
                .returning()
                .get();
            if (failed?.status === 'dead_letter') {
                this.cascadeDeadLetterDependents(tx, id, finishedAt);
            }
            return failed ?? null;
        }, { behavior: 'immediate' });
    }

    static async completeRun(taskId: number, runId: number, log?: string): Promise<Task | null> {
        return db.transaction((tx) => {
            const currentTask = tx
                .select()
                .from(tasks)
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .get();
            const currentRun = tx
                .select({ id: taskRuns.id })
                .from(taskRuns)
                .where(and(
                    eq(taskRuns.id, runId),
                    eq(taskRuns.taskId, taskId),
                    eq(taskRuns.status, 'running'),
                ))
                .get();
            if (!currentTask || !currentRun) return null;

            const finishedAt = new Date();
            const completed = tx
                .update(tasks)
                .set({
                    status: 'done',
                    finishedAt,
                    resultLog: log,
                    retryAfter: null,
                })
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .returning()
                .get();
            if (!completed) return null;

            tx.update(taskRuns)
                .set({ status: 'done', finishedAt, log })
                .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, 'running')))
                .run();
            return completed;
        }, { behavior: 'immediate' });
    }

    static async failRun(
        taskId: number,
        runId: number,
        log?: string,
        options?: {
            setDeadLetter?: boolean;
            retryAfterMs?: number;
            onCascadedDeadLetter?: (cascaded: Task[]) => void;
        },
    ): Promise<Task | null> {
        let cascaded: Task[] = [];
        const failed = db.transaction((tx) => {
            const currentTask = tx
                .select()
                .from(tasks)
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .get();
            const currentRun = tx
                .select({ id: taskRuns.id })
                .from(taskRuns)
                .where(and(
                    eq(taskRuns.id, runId),
                    eq(taskRuns.taskId, taskId),
                    eq(taskRuns.status, 'running'),
                ))
                .get();
            if (!currentTask || !currentRun) return null;

            const newRetryCount = (currentTask.retryCount ?? 0) + 1;
            const maxRetries = currentTask.maxRetries ?? 3;
            const isDeadLetter = options?.setDeadLetter ?? newRetryCount > maxRetries;
            const finishedAt = new Date();
            const retryAfter = isDeadLetter
                ? null
                : (options?.retryAfterMs ?? Date.now() + computeBackoff(
                    newRetryCount,
                    currentTask.retryBackoffMs ?? 30000,
                ));

            const failedTask = tx
                .update(tasks)
                .set({
                    status: isDeadLetter ? 'dead_letter' : 'failed',
                    finishedAt,
                    resultLog: log,
                    retryCount: newRetryCount,
                    retryAfter,
                })
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .returning()
                .get();
            if (!failedTask) return null;

            tx.update(taskRuns)
                .set({ status: 'failed', finishedAt, log })
                .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, 'running')))
                .run();
            if (failedTask.status === 'dead_letter') {
                cascaded = this.cascadeDeadLetterDependents(tx, taskId, finishedAt);
            }
            return failedTask;
        }, { behavior: 'immediate' });
        if (cascaded.length > 0) options?.onCascadedDeadLetter?.(cascaded);
        return failed;
    }

    static async recoverRun(
        taskId: number,
        runId: number,
        log: string,
        options?: {
            onCascadedDeadLetter?: (cascaded: Task[]) => void;
            onClosedCancelledTask?: (task: Task) => void;
        },
    ): Promise<{ status: 'pending' | 'dead_letter'; retryCount: number; retryAfterMs: number | null; task?: Task } | null> {
        let cascaded: Task[] = [];
        let closedCancelledTask: Task | null = null;
        const recovery = db.transaction((tx) => {
            const currentTask = tx
                .select()
                .from(tasks)
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .get();
            const currentRun = tx
                .select({ id: taskRuns.id })
                .from(taskRuns)
                .where(and(
                    eq(taskRuns.id, runId),
                    eq(taskRuns.taskId, taskId),
                    eq(taskRuns.status, 'running'),
                ))
                .get();
            if (!currentRun) return null;

            const finishedAt = new Date();
            tx.update(taskRuns)
                .set({ status: 'failed', finishedAt, log })
                .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, 'running')))
                .run();

            if (!currentTask) {
                const cancelledTask = tx
                    .select()
                    .from(tasks)
                    .where(and(eq(tasks.id, taskId), eq(tasks.status, 'cancelled')))
                    .get();
                if (cancelledTask) closedCancelledTask = cancelledTask;
                return null;
            }
            const retryCount = (currentTask.retryCount ?? 0) + 1;
            const maxRetries = currentTask.maxRetries ?? 3;
            const isDeadLetter = retryCount > maxRetries;
            const recoveryStatus: 'pending' | 'dead_letter' = isDeadLetter ? 'dead_letter' : 'pending';
            const retryAfterMs = isDeadLetter
                ? null
                : Date.now() + computeBackoff(
                    retryCount,
                    currentTask.retryBackoffMs ?? 30000,
                );

            const updatedTask = tx.update(tasks)
                .set({
                    status: recoveryStatus,
                    startedAt: null,
                    finishedAt: isDeadLetter ? finishedAt : null,
                    retryCount,
                    retryAfter: retryAfterMs,
                    resultLog: log,
                })
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .returning()
                .get();
            if (recoveryStatus === 'dead_letter') {
                cascaded = this.cascadeDeadLetterDependents(tx, taskId, finishedAt);
            }
            return {
                status: recoveryStatus,
                retryCount,
                retryAfterMs,
                ...(updatedTask ? { task: updatedTask } : {}),
            };
        }, { behavior: 'immediate' });
        if (closedCancelledTask) options?.onClosedCancelledTask?.(closedCancelledTask);
        if (cascaded.length > 0) options?.onCascadedDeadLetter?.(cascaded);
        return recovery;
    }

    static async interruptRun(
        taskId: number,
        runId: number,
        log: string,
    ): Promise<boolean> {
        return db.transaction((tx) => {
            const currentRun = tx
                .select({ id: taskRuns.id })
                .from(taskRuns)
                .where(and(
                    eq(taskRuns.id, runId),
                    eq(taskRuns.taskId, taskId),
                    eq(taskRuns.status, 'running'),
                ))
                .get();
            if (!currentRun) return false;

            const updatedRun = tx.update(taskRuns)
                .set({ status: 'failed', finishedAt: new Date(), log })
                .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, 'running')))
                .returning({ id: taskRuns.id })
                .get();
            tx.update(tasks)
                .set({
                    status: 'pending',
                    startedAt: null,
                    finishedAt: null,
                    retryAfter: null,
                    resultLog: log,
                })
                .where(and(eq(tasks.id, taskId), eq(tasks.status, 'running')))
                .run();
            return updatedRun != null;
        }, { behavior: 'immediate' });
    }

    static async resolveBlockedDependencies(): Promise<number> {
        const finishedAt = new Date();
        const result = await db
            .update(tasks)
            .set({
                status: 'dead_letter',
                finishedAt,
                retryAfter: null,
                resultLog: '依赖任务不存在、跨项目或已进入不可恢复终态',
            })
            .where(sql`${tasks.id} IN (
                WITH RECURSIVE blocked_task(id) AS (
                    SELECT candidate.id
                    FROM tasks AS candidate
                    WHERE candidate.status IN ('pending', 'failed')
                      AND candidate.depends_on IS NOT NULL
                      AND NOT EXISTS (
                          SELECT 1 FROM tasks AS viable_dependency
                          WHERE viable_dependency.id = candidate.depends_on
                            AND viable_dependency.cwd IS candidate.cwd
                            AND (
                                viable_dependency.status IN ('pending', 'running', 'done')
                                OR (
                                    viable_dependency.status = 'failed'
                                    AND viable_dependency.retry_count <= viable_dependency.max_retries
                                )
                            )
                      )
                    UNION
                    SELECT descendant.id
                    FROM tasks AS descendant
                    INNER JOIN blocked_task ON descendant.depends_on = blocked_task.id
                    WHERE descendant.status IN ('pending', 'failed')
                )
                SELECT id FROM blocked_task
            )`)
            .returning();
        return result.length;
    }

    static async markPendingForRetry(
        id: number,
        retryAfterMs: number,
        retryCount: number,
    ): Promise<Task | null> {
        const result = await db
            .update(tasks)
            .set({
                status: 'pending',
                startedAt: null,
                finishedAt: null,
                retryAfter: retryAfterMs,
                retryCount,
            })
            .where(eq(tasks.id, id))
            .returning();
        return result[0] || null;
    }

    static async markDeadLetter(id: number, retryCount: number): Promise<Task | null> {
        return db.transaction((tx) => {
            const finishedAt = new Date();
            const task = tx
                .update(tasks)
                .set({ status: 'dead_letter', finishedAt, retryCount })
                .where(eq(tasks.id, id))
                .returning()
                .get();
            if (!task) return null;
            this.cascadeDeadLetterDependents(tx, id, finishedAt);
            return task;
        }, { behavior: 'immediate' });
    }

    static async resetRunningToPending(ids: number[]): Promise<number> {
        if (ids.length === 0) return 0;
        const result = await db
            .update(tasks)
            .set({
                status: 'pending',
                startedAt: null,
                finishedAt: null,
            })
            .where(
                and(
                    sql`${tasks.id} IN ${ids}`,
                    eq(tasks.status, 'running'),
                ),
            )
            .returning();
        return result.length;
    }

    static async resetOrphanRunningToPending(): Promise<number> {
        const result = await db
            .update(tasks)
            .set({
                status: 'pending',
                startedAt: null,
                finishedAt: null,
            })
            .where(
                and(
                    eq(tasks.status, 'running'),
                    sql`NOT EXISTS (
                        SELECT 1 FROM ${taskRuns}
                        WHERE ${taskRuns.taskId} = ${tasks.id}
                          AND ${taskRuns.status} = 'running'
                    )`,
                ),
            )
            .returning();
        return result.length;
    }

    static async cancel(
        id: number,
        scope: { cwd?: string; onCascadedDeadLetter?: (cascaded: Task[]) => void } = {},
    ): Promise<Task | null> {
        const conditions = [
            eq(tasks.id, id),
            or(
                eq(tasks.status, 'pending'),
                eq(tasks.status, 'running'),
                eq(tasks.status, 'failed'),
            ),
            ...this.buildScopeWhere(scope),
        ];
        let cascaded: Task[] = [];
        const cancelled = db.transaction((tx) => {
            const finishedAt = new Date();
            const task = tx
                .update(tasks)
                .set({
                    status: 'cancelled',
                    finishedAt,
                    retryAfter: null,
                })
                .where(and(...conditions))
                .returning()
                .get();
            if (!task) return null;
            cascaded = this.cascadeDeadLetterDependents(tx, id, finishedAt);
            return task;
        }, { behavior: 'immediate' });
        if (cascaded.length > 0) scope.onCascadedDeadLetter?.(cascaded);
        return cancelled;
    }

    static async cancelBatch(
        ids: number[],
        scope: { cwd?: string; onCascadedDeadLetter?: (cascaded: Task[]) => void } = {},
    ): Promise<BatchCancelResult> {
        const uniqueIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
        if (uniqueIds.length === 0) {
            return { cancelledIds: [], skippedIds: [], cancelledCount: 0 };
        }
        const cascadedMap = new Map<number, Task>();
        const batchResult = db.transaction((tx) => {
            const finishedAt = new Date();
            const cancelledIds: number[] = [];
            const skippedIds: number[] = [];
            for (const id of uniqueIds) {
                const task = tx
                    .update(tasks)
                    .set({
                        status: 'cancelled',
                        finishedAt,
                        retryAfter: null,
                    })
                    .where(and(
                        eq(tasks.id, id),
                        or(
                            eq(tasks.status, 'pending'),
                            eq(tasks.status, 'running'),
                            eq(tasks.status, 'failed'),
                        ),
                        ...this.buildScopeWhere(scope),
                    ))
                    .returning({ id: tasks.id })
                    .get();
                if (task) {
                    cancelledIds.push(task.id);
                } else {
                    skippedIds.push(id);
                }
            }
            for (const cancelledId of cancelledIds) {
                for (const dependent of this.cascadeDeadLetterDependents(tx, cancelledId, finishedAt)) {
                    cascadedMap.set(dependent.id, dependent);
                }
            }
            return {
                cancelledIds,
                skippedIds,
                cancelledCount: cancelledIds.length,
            };
        }, { behavior: 'immediate' });
        if (cascadedMap.size > 0) scope.onCascadedDeadLetter?.([...cascadedMap.values()]);
        return batchResult;
    }

    static async retry(id: number, scope: { cwd?: string } = {}): Promise<Task | null> {
        const conditions = [
            eq(tasks.id, id),
            or(eq(tasks.status, 'failed'), eq(tasks.status, 'dead_letter')),
            ...this.buildScopeWhere(scope),
        ];
        return db.transaction((tx) => tx
            .update(tasks)
            .set({
                status: 'pending',
                startedAt: null,
                finishedAt: null,
                retryAfter: null,
                retryCount: 0,
            })
            .where(and(...conditions, hasViableDependency()))
            .returning()
            .get() ?? null, { behavior: 'immediate' });
    }

    static async retryIds(
        ids: number[],
        scope: { cwd?: string } = {},
    ): Promise<{ retriedIds: number[]; skippedIds: number[]; retriedCount: number }> {
        const uniqueIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
        if (uniqueIds.length === 0) {
            return { retriedIds: [], skippedIds: [], retriedCount: 0 };
        }
        return db.transaction((tx) => {
            const retriedIds: number[] = [];
            let remaining = [...uniqueIds].sort((a, b) => a - b);
            // 按根到叶收敛：批内包含父子依赖链时，先恢复前置任务再恢复下游任务，不受勾选顺序影响。
            while (remaining.length > 0) {
                let progressed = false;
                const nextRemaining: number[] = [];
                for (const id of remaining) {
                    const retried = tx
                        .update(tasks)
                        .set({
                            status: 'pending',
                            startedAt: null,
                            finishedAt: null,
                            retryAfter: null,
                            retryCount: 0,
                        })
                        .where(and(
                            eq(tasks.id, id),
                            or(eq(tasks.status, 'failed'), eq(tasks.status, 'dead_letter')),
                            ...this.buildScopeWhere(scope),
                            hasViableDependency(),
                        ))
                        .returning({ id: tasks.id })
                        .get();
                    if (retried) {
                        retriedIds.push(retried.id);
                        progressed = true;
                    } else {
                        nextRemaining.push(id);
                    }
                }
                remaining = nextRemaining;
                if (!progressed) break;
            }
            return {
                retriedIds,
                skippedIds: remaining,
                retriedCount: retriedIds.length,
            };
        }, { behavior: 'immediate' });
    }

    static async retryBatch(batchId: string, scope: { cwd?: string } = {}): Promise<number> {
        const normalizedBatchId = normalizeTaskBatchId(batchId);
        if (!normalizedBatchId) return 0;
        const sqlite = getSqlite();
        const scopeFilter = scope.cwd === undefined ? '' : 'AND candidate.cwd = ?';
        const parameters = scope.cwd === undefined
            ? [
                normalizedBatchId,
                normalizedBatchId,
                normalizedBatchId,
                TASK_BATCH_TRIM_CHARACTERS,
                normalizedBatchId,
            ]
            : [
                normalizedBatchId,
                normalizedBatchId,
                normalizedBatchId,
                TASK_BATCH_TRIM_CHARACTERS,
                normalizedBatchId,
                scope.cwd,
            ];

        return db.transaction(() => sqlite.query(`
            WITH RECURSIVE
            matched_batch_ids(id) AS MATERIALIZED (
                SELECT id FROM tasks WHERE batch_id = ?
                UNION ALL
                SELECT id FROM tasks
                WHERE batch_id IS NOT NULL
                  AND batch_id <> ?
                  AND length(batch_id) > length(?)
                  AND trim(batch_id, ?) = ?
            ),
            candidate(id, cwd, depends_on) AS MATERIALIZED (
                SELECT candidate.id, candidate.cwd, candidate.depends_on
                FROM tasks AS candidate
                INNER JOIN matched_batch_ids AS mb ON mb.id = candidate.id
                WHERE candidate.status IN ('failed', 'dead_letter')
                  ${scopeFilter}
            ),
            retryable(id, cwd, depends_on) AS (
                SELECT candidate.id,
                       candidate.cwd,
                       candidate.depends_on
                FROM candidate
                WHERE candidate.depends_on IS NULL
                   OR (
                       NOT EXISTS (
                           SELECT 1 FROM candidate AS internal_parent
                           WHERE internal_parent.id = candidate.depends_on
                       )
                       AND EXISTS (
                           SELECT 1 FROM tasks AS external_parent
                           WHERE external_parent.id = candidate.depends_on
                             AND external_parent.cwd IS candidate.cwd
                             AND (
                                 external_parent.status IN ('pending', 'running', 'done')
                                 OR (
                                     external_parent.status = 'failed'
                                     AND external_parent.retry_count <= external_parent.max_retries
                                 )
                             )
                       )
                   )
                UNION
                SELECT child.id,
                       child.cwd,
                       child.depends_on
                FROM candidate AS child
                INNER JOIN retryable AS parent
                    ON child.depends_on = parent.id
                   AND child.cwd IS parent.cwd
            )
            UPDATE tasks
            SET status = 'pending',
                started_at = NULL,
                finished_at = NULL,
                retry_after = NULL,
                retry_count = 0
            WHERE id IN (SELECT id FROM retryable)
        `).run(...parameters).changes, { behavior: 'immediate' });
    }

    static async getById(id: number, scope: { cwd?: string } = {}): Promise<Task | null> {
        const conditions = [eq(tasks.id, id), ...this.buildScopeWhere(scope)];
        const result = await db.select().from(tasks).where(and(...conditions));
        return result[0] || null;
    }

    static async list(options: TaskListOptions = {}): Promise<Task[]> {
        const conditions = this.buildListConditions(options);
        let query = (options.excludeResultLog
            ? db.select({
                id: tasks.id,
                name: tasks.name,
                agent: tasks.agent,
                model: tasks.model,
                variant: tasks.variant,
                prompt: tasks.prompt,
                cwd: tasks.cwd,
                category: tasks.category,
                importance: tasks.importance,
                urgency: tasks.urgency,
                batchId: tasks.batchId,
                dependsOn: tasks.dependsOn,
                status: tasks.status,
                createdAt: tasks.createdAt,
                startedAt: tasks.startedAt,
                finishedAt: tasks.finishedAt,
                resultLog: sql<string | null>`NULL`,
                retryCount: tasks.retryCount,
                maxRetries: tasks.maxRetries,
                retryBackoffMs: tasks.retryBackoffMs,
                retryAfter: tasks.retryAfter,
                timeoutMs: tasks.timeoutMs,
                templateId: tasks.templateId,
                scheduledAt: tasks.scheduledAt,
                metadata: tasks.metadata,
            }).from(tasks)
            : db.select().from(tasks)
        ).$dynamic();

        if (conditions.length > 0) {
            query = query.where(and(...conditions));
        }

        query = query.orderBy(desc(tasks.createdAt), desc(tasks.id));

        if (options.limit) {
            query = query.limit(options.limit);
        }
        if (options.offset) {
            query = query.offset(options.offset);
        }

        return await query;
    }

    static async listCompact(options: TaskListOptions = {}): Promise<TaskCompactRow[]> {
        const conditions = this.buildListConditions(options);
        let query = db
            .select({
                id: tasks.id,
                name: tasks.name,
                agent: tasks.agent,
                model: tasks.model,
                variant: tasks.variant,
                prompt: tasks.prompt,
                cwd: tasks.cwd,
                category: tasks.category,
                importance: tasks.importance,
                urgency: tasks.urgency,
                batchId: tasks.batchId,
                dependsOn: tasks.dependsOn,
                status: tasks.status,
                createdAt: tasks.createdAt,
                startedAt: tasks.startedAt,
                finishedAt: tasks.finishedAt,
                retryCount: tasks.retryCount,
                maxRetries: tasks.maxRetries,
                retryBackoffMs: tasks.retryBackoffMs,
                retryAfter: tasks.retryAfter,
                timeoutMs: tasks.timeoutMs,
                templateId: tasks.templateId,
                scheduledAt: tasks.scheduledAt,
                metadata: tasks.metadata,
                hasResultLog: sql<number>`CASE WHEN ${tasks.resultLog} IS NOT NULL AND length(${tasks.resultLog}) > 0 THEN 1 ELSE 0 END`,
                resultLogPreview: sql<string | null>`CASE WHEN ${tasks.resultLog} IS NULL THEN NULL WHEN ${tasks.status} IN ('failed', 'dead_letter') THEN substr(${tasks.resultLog}, -512) ELSE substr(${tasks.resultLog}, 1, 512) END`,
            })
            .from(tasks)
            .$dynamic();

        if (conditions.length > 0) {
            query = query.where(and(...conditions));
        }
        query = query.orderBy(desc(tasks.createdAt), desc(tasks.id));
        if (options.limit) query = query.limit(options.limit);
        if (options.offset) query = query.offset(options.offset);

        const rows = await query;
        return rows.map((row) => ({
            ...row,
            resultLog: null,
            hasResultLog: Number(row.hasResultLog) === 1,
            resultLogPreview: row.resultLogPreview,
        }));
    }

    static async stats(options: {
        batchId?: string;
        cwd?: string;
        legacyCwd?: boolean;
    } = {}): Promise<Record<string, number>> {
        const conditions: SQL[] = [];
        if (options.batchId !== undefined) {
            const batchId = normalizeTaskBatchId(options.batchId);
            conditions.push(batchId ? batchIdMatchCondition(batchId) : sql`0`);
        }
        if (options.legacyCwd) {
            conditions.push(legacyCwdCondition());
        } else if (options.cwd !== undefined) {
            conditions.push(eq(tasks.cwd, options.cwd));
        }
        const whereCondition = conditions.length > 0 ? and(...conditions) : undefined;

        const result = await db
            .select({
                status: tasks.status,
                count: sql<number>`count(*)`,
            })
            .from(tasks)
            .where(whereCondition)
            .groupBy(tasks.status);

        const stats: Record<string, number> = {
            total: 0,
            pending: 0,
            running: 0,
            done: 0,
            failed: 0,
            dead_letter: 0,
            cancelled: 0,
        };

        for (const row of result) {
            if (row.status) {
                stats[row.status] = Number(row.count);
                stats.total += Number(row.count);
            }
        }

        return stats;
    }

    static async dashboardOverview(
        cwdOrOptions?: string | { cwd?: string; legacyCwd?: boolean; projectLimit?: number },
    ): Promise<DashboardOverview> {
        const options = typeof cwdOrOptions === 'string'
            ? { cwd: cwdOrOptions }
            : (cwdOrOptions ?? {});
        const projectLimit = options.projectLimit ?? 100;
        validateIntegerField('projectLimit', projectLimit, 1, 1000);

        const cutoff7dSec = Math.floor(Date.now() / 1000) - 7 * 86_400;
        const sqlite = getSqlite();
        const insideOuterTransaction = sqlite.inTransaction;
        let cacheEntry = dashboardOverviewCache.get(sqlite);
        if (!cacheEntry) {
            cacheEntry = { writeEpoch: 0, snapshot: null };
            dashboardOverviewCache.set(sqlite, cacheEntry);
        }

        let snapshot: DashboardOverviewSnapshot | null = null;
        if (!insideOuterTransaction) {
            const stamp = readSqliteMutationStamp(sqlite);
            const cached = cacheEntry.snapshot;
            const cacheHit = cached !== null
                && cached.dataVersion === stamp.dataVersion
                && cached.totalChanges === stamp.totalChanges
                && cached.writeEpoch === cacheEntry.writeEpoch
                && cutoff7dSec >= cached.computedCutoff7dSec
                && (cached.next7dExpirySec === null || cutoff7dSec <= cached.next7dExpirySec);
            if (cacheHit) {
                snapshot = cached;
            }
        }

        if (snapshot === null) {
            let statusRows: Array<{
                project_cwd: string | null;
                task_status: string | null;
                status_count: number;
                last_created_at: number | null;
                last_task_id: number;
                done_7d: number;
                failed_7d: number;
                duration_sum_ms_7d: number;
                duration_count_7d: number;
                min_finished_7d: number | null;
            }>;
            let extraActiveRows: Array<{
                project_cwd: string | null;
                extra_active: number;
            }>;
            let snapshotStamp: { dataVersion: number; totalChanges: number } | null = null;
            let snapshotWriteEpoch = cacheEntry.writeEpoch;

            if (!insideOuterTransaction) {
                sqlite.exec('BEGIN DEFERRED');
            }
            try {
                // 在同一只读事务内先读 statusRows 固定 SQLite 读快照，再读 extraActiveRows 与 version stamp，
                // 保证两段聚合和版本戳严格对应同一个读快照，不会跨事务拼装不一致统计。
                statusRows = sqlite.query(DASHBOARD_OVERVIEW_BY_STATUS_SQL).all(
                    cutoff7dSec,
                    cutoff7dSec,
                    cutoff7dSec,
                    cutoff7dSec,
                    cutoff7dSec,
                ) as typeof statusRows;
                extraActiveRows = sqlite.query(DASHBOARD_OVERVIEW_EXTRA_ACTIVE_RUNS_SQL).all() as typeof extraActiveRows;
                if (!insideOuterTransaction) {
                    snapshotStamp = readSqliteMutationStamp(sqlite);
                    snapshotWriteEpoch = cacheEntry.writeEpoch;
                    sqlite.exec('COMMIT');
                }
            } catch (error) {
                if (!insideOuterTransaction && sqlite.inTransaction) {
                    try { sqlite.exec('ROLLBACK'); } catch {}
                }
                throw error;
            }

            const globalStats = emptyDashboardStats();
            const legacyStats = emptyDashboardStats();
            let hasLegacyCwd = false;
            let legacyTaskCount = 0;
            let next7dExpirySec: number | null = null;

            interface ProjectAccumulator {
                cwd: string;
                stats: DashboardStatusStats;
                lastCreatedAtSec: number;
                lastTaskId: number;
                done7d: number;
                failed7d: number;
                durationSumMs7d: number;
                durationCount7d: number;
            }

            const projectMap = new Map<string, ProjectAccumulator>();
            const getOrCreateProject = (cwd: string): ProjectAccumulator => {
                let acc = projectMap.get(cwd);
                if (!acc) {
                    acc = {
                        cwd,
                        stats: emptyDashboardStats(),
                        lastCreatedAtSec: -1,
                        lastTaskId: 0,
                        done7d: 0,
                        failed7d: 0,
                        durationSumMs7d: 0,
                        durationCount7d: 0,
                    };
                    projectMap.set(cwd, acc);
                }
                return acc;
            };

            const applyStatusCount = (target: DashboardStatusStats, status: string | null, count: number) => {
                target.total += count;
                switch (status) {
                    case 'pending':
                        target.pending += count;
                        break;
                    case 'running':
                        target.running += count;
                        target.activeExecution += count;
                        break;
                    case 'done':
                        target.done += count;
                        break;
                    case 'failed':
                        target.failed += count;
                        break;
                    case 'dead_letter':
                        target.dead_letter += count;
                        break;
                    case 'cancelled':
                        target.cancelled += count;
                        break;
                }
            };

            for (const row of statusRows) {
                const count = Number(row.status_count ?? 0);
                applyStatusCount(globalStats, row.task_status, count);

                if (row.min_finished_7d !== null && row.min_finished_7d !== undefined) {
                    const candidate = Number(row.min_finished_7d);
                    if (next7dExpirySec === null || candidate < next7dExpirySec) {
                        next7dExpirySec = candidate;
                    }
                }

                const isLegacy = row.project_cwd === null || row.project_cwd.trim() === '';
                if (isLegacy) {
                    if (count > 0) hasLegacyCwd = true;
                    legacyTaskCount += count;
                    applyStatusCount(legacyStats, row.task_status, count);
                    continue;
                }

                const acc = getOrCreateProject(row.project_cwd!);
                applyStatusCount(acc.stats, row.task_status, count);
                const rowCreated = row.last_created_at === null ? -1 : Number(row.last_created_at);
                if (rowCreated > acc.lastCreatedAtSec) acc.lastCreatedAtSec = rowCreated;
                const rowLastId = Number(row.last_task_id ?? 0);
                if (rowLastId > acc.lastTaskId) acc.lastTaskId = rowLastId;
                acc.done7d += Number(row.done_7d ?? 0);
                acc.failed7d += Number(row.failed_7d ?? 0);
                acc.durationSumMs7d += Number(row.duration_sum_ms_7d ?? 0);
                acc.durationCount7d += Number(row.duration_count_7d ?? 0);
            }

            for (const extraRow of extraActiveRows) {
                const extra = Number(extraRow.extra_active ?? 0);
                if (extra <= 0) continue;
                globalStats.activeExecution += extra;
                const isLegacy = extraRow.project_cwd === null || extraRow.project_cwd.trim() === '';
                if (isLegacy) {
                    legacyStats.activeExecution += extra;
                    continue;
                }
                const acc = projectMap.get(extraRow.project_cwd!);
                if (acc) {
                    acc.stats.activeExecution += extra;
                }
            }

            const byCwdStats = new Map<string, DashboardStatusStats>();
            const sortedAccumulators = [...projectMap.values()].sort((a, b) => (
                (b.lastCreatedAtSec - a.lastCreatedAtSec) || (b.lastTaskId - a.lastTaskId)
            ));
            const sortedProjects: DashboardProjectSummary[] = [];
            for (const acc of sortedAccumulators) {
                byCwdStats.set(acc.cwd, acc.stats);
                sortedProjects.push({
                    cwd: acc.cwd,
                    total: acc.stats.total,
                    pending: acc.stats.pending,
                    running: acc.stats.activeExecution,
                    failed: acc.stats.failed + acc.stats.dead_letter,
                    done: acc.stats.done,
                    deadLetter: acc.stats.dead_letter,
                    cancelled: acc.stats.cancelled,
                    lastCreatedAt: acc.lastCreatedAtSec < 0 ? null : acc.lastCreatedAtSec * 1000,
                    done7d: acc.done7d,
                    failed7d: acc.failed7d,
                    avgDurationMs7d: acc.durationCount7d > 0
                        ? Math.round(acc.durationSumMs7d / acc.durationCount7d)
                        : null,
                });
            }

            snapshot = {
                dataVersion: snapshotStamp?.dataVersion ?? -1,
                totalChanges: snapshotStamp?.totalChanges ?? -1,
                writeEpoch: snapshotWriteEpoch,
                computedCutoff7dSec: cutoff7dSec,
                next7dExpirySec,
                global: globalStats,
                legacyStats,
                hasLegacyCwd,
                legacyTaskCount,
                byCwdStats,
                sortedProjects,
            };
            if (!insideOuterTransaction && snapshotStamp !== null) {
                cacheEntry.snapshot = snapshot;
            }
        }

        const resolvedScoped = options.legacyCwd
            ? cloneDashboardStats(snapshot!.legacyStats)
            : options.cwd !== undefined
                ? cloneDashboardStats(snapshot!.byCwdStats.get(options.cwd) ?? emptyDashboardStats())
                : cloneDashboardStats(snapshot!.global);

        return {
            global: cloneDashboardStats(snapshot!.global),
            scoped: resolvedScoped,
            projects: snapshot!.sortedProjects.slice(0, projectLimit).map((item) => ({ ...item })),
            hasLegacyCwd: snapshot!.hasLegacyCwd,
            legacyTaskCount: snapshot!.legacyTaskCount,
        };
    }

    static async projectSummaries(limit = 100): Promise<TaskProjectSummary[]> {
        validateIntegerField('limit', limit, 1, 1000);
        const overview = await this.dashboardOverview({ projectLimit: limit });
        return overview.projects.map((project) => ({
            cwd: project.cwd,
            total: project.total,
            pending: project.pending,
            running: project.running,
            failed: project.failed,
            done: project.done,
            lastCreatedAt: project.lastCreatedAt,
        }));
    }

    static async delete(id: number, scope: { cwd?: string } = {}): Promise<boolean> {
        const conditions = [
            eq(tasks.id, id),
            sql`${tasks.status} <> 'running'`,
            sql`NOT EXISTS (
                SELECT 1 FROM ${taskRuns}
                WHERE ${taskRuns.taskId} = ${tasks.id}
                  AND ${taskRuns.status} = 'running'
            )`,
            hasNoExecutableDependents(),
            ...this.buildScopeWhere(scope),
        ];
        const result = await db.delete(tasks).where(and(...conditions)).returning();
        if (result.length > 0) {
            // 正式 Schema 使用 ON DELETE CASCADE；测试库未启用外键，仍需显式收敛关联记录。
            await db.delete(taskRuns).where(eq(taskRuns.taskId, id));
            return true;
        }

        if (!await this.getById(id, scope)) return false;

        const dependent = await db
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(
                eq(tasks.dependsOn, id),
                sql`${tasks.status} IN ('pending', 'running', 'failed', 'dead_letter')`,
            ))
            .orderBy(asc(tasks.id))
            .limit(1);
        if (dependent[0]) {
            throw new TaskDeletionConflictError(
                `任务 #${id} 仍被可执行任务 #${dependent[0].id} 依赖，请先处理依赖任务`,
            );
        }
        throw new TaskDeletionConflictError(
            `任务 #${id} 正在运行，请先取消任务并等待执行进程退出`,
        );
    }

    static async deleteBatch(
        ids: number[],
        scope: { cwd?: string } = {},
    ): Promise<BatchDeleteResult> {
        const uniqueIds = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
        if (uniqueIds.length === 0) {
            return { deletedIds: [], notFoundIds: [], conflicts: [], deletedCount: 0 };
        }
        return db.transaction((tx) => {
            const deletedIds: number[] = [];
            let remaining = [...uniqueIds].sort((a, b) => b - a);

            // 按叶到根收敛：当批内同时包含前置任务与下游任务时，先删下游再删前置，同时严守全部安全护栏。
            while (remaining.length > 0) {
                let progressed = false;
                const nextRemaining: number[] = [];
                for (const id of remaining) {
                    const deleted = tx.delete(tasks).where(and(
                        eq(tasks.id, id),
                        sql`${tasks.status} <> 'running'`,
                        sql`NOT EXISTS (
                            SELECT 1 FROM ${taskRuns}
                            WHERE ${taskRuns.taskId} = ${tasks.id}
                              AND ${taskRuns.status} = 'running'
                        )`,
                        hasNoExecutableDependents(),
                        ...this.buildScopeWhere(scope),
                    )).returning({ id: tasks.id }).get();
                    if (deleted) {
                        tx.delete(taskRuns).where(eq(taskRuns.taskId, id)).run();
                        deletedIds.push(id);
                        progressed = true;
                    } else {
                        nextRemaining.push(id);
                    }
                }
                remaining = nextRemaining;
                if (!progressed) break;
            }

            const notFoundIds: number[] = [];
            const conflicts: BatchDeleteConflict[] = [];
            for (const id of remaining) {
                const exists = tx
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(and(eq(tasks.id, id), ...this.buildScopeWhere(scope)))
                    .get();
                if (!exists) {
                    notFoundIds.push(id);
                    continue;
                }
                const dependent = tx
                    .select({ id: tasks.id })
                    .from(tasks)
                    .where(and(
                        eq(tasks.dependsOn, id),
                        sql`${tasks.status} IN ('pending', 'running', 'failed', 'dead_letter')`,
                    ))
                    .orderBy(asc(tasks.id))
                    .limit(1)
                    .get();
                conflicts.push({
                    id,
                    reason: dependent
                        ? `任务 #${id} 仍被可执行任务 #${dependent.id} 依赖，请先处理依赖任务`
                        : `任务 #${id} 正在运行，请先取消任务并等待执行进程退出`,
                });
            }

            return {
                deletedIds,
                notFoundIds,
                conflicts,
                deletedCount: deletedIds.length,
            };
        }, { behavior: 'immediate' });
    }

    static async deleteOlderThan(
        retentionDays: number,
        shouldStop: () => boolean = () => false,
    ): Promise<number> {
        const cutoffSec = Math.floor(Date.now() / 1000) - retentionDays * 86400;
        const batchSize = 500;
        const sqlite = getSqlite();
        cleanupInvocation += 1;
        const candidateTable = `cleanup_candidates_${process.pid}_${cleanupInvocation}`;
        let deletedTotal = 0;

        sqlite.exec(`
            CREATE TEMP TABLE ${candidateTable} (
                id INTEGER NOT NULL PRIMARY KEY
            ) WITHOUT ROWID;
        `);

        // 使用 prepare() + finally finalize() 避免 bun:sqlite 的 query() 缓存语句锁住临时表导致 DROP 触发 SQLITE_LOCKED。
        const clearCandidatesStmt = sqlite.prepare(`DELETE FROM ${candidateTable}`);
        const firstPageCandidatesStmt = sqlite.prepare(`
            INSERT INTO ${candidateTable}(id)
            SELECT candidate.id
            FROM tasks AS candidate
            WHERE candidate.status IN ('done', 'dead_letter', 'cancelled')
              AND candidate.finished_at IS NOT NULL
              AND candidate.finished_at < ?
              AND NOT EXISTS (
                  SELECT 1 FROM task_runs AS active_run
                  WHERE active_run.task_id = candidate.id
                    AND active_run.status = 'running'
              )
            ORDER BY candidate.id DESC
            LIMIT ?
        `);
        const nextPageCandidatesStmt = sqlite.prepare(`
            INSERT INTO ${candidateTable}(id)
            SELECT candidate.id
            FROM tasks AS candidate
            WHERE candidate.status IN ('done', 'dead_letter', 'cancelled')
              AND candidate.finished_at IS NOT NULL
              AND candidate.finished_at < ?
              AND candidate.id < ?
              AND NOT EXISTS (
                  SELECT 1 FROM task_runs AS active_run
                  WHERE active_run.task_id = candidate.id
                    AND active_run.status = 'running'
              )
            ORDER BY candidate.id DESC
            LIMIT ?
        `);
        const minCandidateStmt = sqlite.prepare(`SELECT min(id) AS nextCeilingId FROM ${candidateTable}`);
        const pruneAnomalousStmt = sqlite.prepare(`
            DELETE FROM ${candidateTable}
            WHERE EXISTS (
                SELECT 1 FROM tasks AS anomalous
                WHERE anomalous.id = ${candidateTable}.id
                  AND anomalous.depends_on IS NOT NULL
                  AND anomalous.depends_on >= anomalous.id
            )
        `);
        const pruneDependentStmt = sqlite.prepare(`
            DELETE FROM ${candidateTable}
            WHERE EXISTS (
                SELECT 1 FROM tasks AS dependent_task
                WHERE dependent_task.depends_on = ${candidateTable}.id
                  AND NOT EXISTS (
                      SELECT 1 FROM ${candidateTable} AS selected_dependent
                      WHERE selected_dependent.id = dependent_task.id
                  )
            )
        `);
        const countSelectedStmt = sqlite.prepare(`SELECT count(*) AS count FROM ${candidateTable}`);
        const deleteTasksStmt = sqlite.prepare(`
            DELETE FROM tasks
            WHERE id IN (SELECT id FROM ${candidateTable})
        `);
        const verifyRemainingStmt = sqlite.prepare(`
            SELECT count(*) AS count
            FROM tasks
            WHERE id IN (SELECT id FROM ${candidateTable})
        `);

        try {
            let ceilingId: number | null = null;
            while (true) {
                if (shouldStop()) return deletedTotal;
                const batch = db.transaction(() => {
                    clearCandidatesStmt.run();
                    const rawCount = ceilingId == null
                        ? firstPageCandidatesStmt.run(cutoffSec, batchSize).changes
                        : nextPageCandidatesStmt.run(cutoffSec, ceilingId, batchSize).changes;
                    if (rawCount === 0) return { deleted: 0, nextCeilingId: null };
                    const rawPage = minCandidateStmt.get() as { nextCeilingId: number };

                    // 正常依赖边总是 child.id > parent.id。反向边或自环说明数据异常，
                    // 先保留该节点，再通过下面的叶到根剪枝保留整个受影响祖先链。
                    pruneAnomalousStmt.run();

                    while (true) {
                        const pruned = pruneDependentStmt.run().changes;
                        if (pruned === 0) break;
                    }

                    const selected = countSelectedStmt.get() as { count: number };
                    if (selected.count === 0) {
                        return { deleted: 0, nextCeilingId: rawPage.nextCeilingId };
                    }

                    deleteTasksStmt.run();
                    const remaining = verifyRemainingStmt.get() as { count: number };
                    if (remaining.count !== 0) {
                        throw new Error('历史清理候选在同一写事务内发生漂移，已回滚本批删除');
                    }
                    return { deleted: selected.count, nextCeilingId: rawPage.nextCeilingId };
                }, { behavior: 'immediate' });
                if (batch.nextCeilingId == null) break;
                ceilingId = batch.nextCeilingId;
                deletedTotal += batch.deleted;

                await Bun.sleep(0);
                if (shouldStop()) return deletedTotal;
            }
            return deletedTotal;
        } finally {
            clearCandidatesStmt.finalize();
            firstPageCandidatesStmt.finalize();
            nextPageCandidatesStmt.finalize();
            minCandidateStmt.finalize();
            pruneAnomalousStmt.finalize();
            pruneDependentStmt.finalize();
            countSelectedStmt.finalize();
            deleteTasksStmt.finalize();
            verifyRemainingStmt.finalize();
            sqlite.exec(`DROP TABLE IF EXISTS ${candidateTable}`);
        }
    }
}
