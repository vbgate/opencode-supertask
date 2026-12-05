import { db, getSqlite, schema } from '@core/db';
import { eq, desc, and, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import type { TaskRun, NewTaskRun, TaskRunStatus } from '@core/db/schema';
import { isProcessAlive } from '@core/process-control';
import { escapeLikePattern } from './task.service';

const { tasks, taskRuns } = schema;

export interface StaleRunInfo {
    runId: number;
    taskId: number;
    childPid: number | null;
    workerPid: number | null;
    launchProtocol: string | null;
    lockedBy: string | null;
    taskRetryCount: number;
    taskMaxRetries: number;
    taskRetryBackoffMs: number;
    taskStatus: string | null;
    taskCwd: string | null;
    ownerAlive: boolean;
}

export interface LegacyQuarantinedRun {
    runId: number;
    taskId: number;
    taskStatus: string | null;
    taskCwd: string | null;
    workerPid: number | null;
    ownerAlive: boolean;
}

export interface AbandonedLegacyRun {
    runId: number;
    taskId: number;
    runStatus: 'failed';
    taskStatus: 'cancelled';
}

export interface TaskRunMeta {
    id: number;
    taskId: number;
    sessionId: string | null;
    model: string | null;
    variant: string | null;
    status: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    lockedAt: number | null;
    lockedBy: string | null;
    heartbeatAt: number | null;
    workerPid: number | null;
    childPid: number | null;
    launchProtocol: string | null;
    hasLog: boolean;
    logLength: number;
    logPreview: string | null;
}

export interface TaskRunListMetaOptions {
    limit?: number;
    offset?: number;
    taskId?: number;
    status?: TaskRunStatus;
    cwd?: string;
    legacyCwd?: boolean;
    includePreview?: boolean;
    search?: string;
}

export interface TaskRunLogOptions {
    tailLines?: number;
    tailChars?: number;
    offset?: number;
    limit?: number;
    cwd?: string;
    taskId?: number;
}

export interface TaskRunLogSlice {
    id: number;
    taskId: number;
    status: string | null;
    sessionId: string | null;
    log: string;
    totalLength: number;
    truncated: boolean;
}

export class LegacyRunAbandonConflictError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'LegacyRunAbandonConflictError';
    }
}

export class TaskRunService {
    static async create(data: NewTaskRun): Promise<TaskRun> {
        const result = await db.insert(taskRuns).values(data).returning();
        return result[0];
    }

    static async updateSessionId(id: number, sessionId: string): Promise<TaskRun | null> {
        const result = await db
            .update(taskRuns)
            .set({ sessionId })
            .where(and(eq(taskRuns.id, id), eq(taskRuns.status, 'running')))
            .returning();
        return result[0] || null;
    }

    static async done(id: number, log?: string): Promise<TaskRun | null> {
        const result = await db
            .update(taskRuns)
            .set({
                status: 'done',
                finishedAt: new Date(),
                log,
            })
            .where(and(eq(taskRuns.id, id), eq(taskRuns.status, 'running')))
            .returning();
        return result[0] || null;
    }

    static async fail(id: number, log?: string): Promise<TaskRun | null> {
        const result = await db
            .update(taskRuns)
            .set({
                status: 'failed',
                finishedAt: new Date(),
                log,
            })
            .where(and(eq(taskRuns.id, id), eq(taskRuns.status, 'running')))
            .returning();
        return result[0] || null;
    }

    static async heartbeat(id: number): Promise<TaskRun | null> {
        const result = await db
            .update(taskRuns)
            .set({ heartbeatAt: Date.now() })
            .where(and(eq(taskRuns.id, id), eq(taskRuns.status, 'running')))
            .returning();
        return result[0] || null;
    }

    static async updatePid(
        id: number,
        workerPid: number,
        childPid: number,
        lockedBy = `gateway-${process.pid}`,
    ): Promise<TaskRun | null> {
        const result = await db
            .update(taskRuns)
            .set({
                workerPid,
                childPid,
                lockedAt: Date.now(),
                lockedBy,
            })
            .where(and(eq(taskRuns.id, id), eq(taskRuns.status, 'running')))
            .returning();
        return result[0] || null;
    }

    static async getById(id: number): Promise<TaskRun | null> {
        const result = await db.select().from(taskRuns).where(eq(taskRuns.id, id));
        return result[0] || null;
    }

    static async listByTaskId(taskId: number): Promise<TaskRun[]> {
        return await db
            .select()
            .from(taskRuns)
            .where(eq(taskRuns.taskId, taskId))
            .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id));
    }

    static async getLatestByTaskId(taskId: number): Promise<TaskRun | null> {
        const result = await db
            .select()
            .from(taskRuns)
            .where(eq(taskRuns.taskId, taskId))
            .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id))
            .limit(1);
        return result[0] || null;
    }

    static async getLatestByTaskIds(taskIds: number[]): Promise<Map<number, TaskRun>> {
        if (taskIds.length === 0) return new Map();

        const latestRuns = await db
            .select()
            .from(taskRuns)
            .where(inArray(taskRuns.taskId, taskIds))
            .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id));

        const result = new Map<number, TaskRun>();
        for (const run of latestRuns) {
            if (!result.has(run.taskId)) {
                result.set(run.taskId, run);
            }
        }
        return result;
    }

    static async getLatestMetaByTaskIds(
        taskIds: number[],
        options: { includePreview?: boolean } = {},
    ): Promise<Map<number, TaskRunMeta>> {
        const uniqueIds = [...new Set(taskIds.filter((id) => Number.isInteger(id) && id > 0))];
        if (uniqueIds.length === 0) return new Map();

        const includePreview = options.includePreview ?? true;
        const previewExpr = includePreview
            ? "CASE WHEN r.log IS NULL THEN NULL WHEN r.status = 'failed' THEN substr(r.log, -512) ELSE substr(r.log, 1, 512) END"
            : 'NULL';
        const sqlite = getSqlite();
        const rows = sqlite.query(`
            WITH ranked AS (
                SELECT
                    r.id,
                    r.task_id,
                    r.session_id,
                    r.model,
                    r.variant,
                    r.status,
                    r.started_at,
                    r.finished_at,
                    r.locked_at,
                    r.locked_by,
                    r.heartbeat_at,
                    r.worker_pid,
                    r.child_pid,
                    r.launch_protocol,
                    CASE WHEN r.log IS NOT NULL AND length(r.log) > 0 THEN 1 ELSE 0 END AS has_log,
                    COALESCE(length(r.log), 0) AS log_length,
                    ${previewExpr} AS log_preview,
                    ROW_NUMBER() OVER (PARTITION BY r.task_id ORDER BY r.started_at DESC, r.id DESC) AS rn
                FROM task_runs AS r
                WHERE r.task_id IN (SELECT value FROM json_each(?))
            )
            SELECT
                id, task_id, session_id, model, variant, status,
                started_at, finished_at, locked_at, locked_by,
                heartbeat_at, worker_pid, child_pid, launch_protocol,
                has_log, log_length, log_preview
            FROM ranked
            WHERE rn = 1
        `).all(JSON.stringify(uniqueIds)) as Array<{
            id: number;
            task_id: number;
            session_id: string | null;
            model: string | null;
            variant: string | null;
            status: string | null;
            started_at: number | null;
            finished_at: number | null;
            locked_at: number | null;
            locked_by: string | null;
            heartbeat_at: number | null;
            worker_pid: number | null;
            child_pid: number | null;
            launch_protocol: string | null;
            has_log: number;
            log_length: number;
            log_preview: string | null;
        }>;

        const result = new Map<number, TaskRunMeta>();
        for (const row of rows) {
            result.set(row.task_id, {
                id: Number(row.id),
                taskId: Number(row.task_id),
                sessionId: row.session_id,
                model: row.model,
                variant: row.variant,
                status: row.status,
                startedAt: row.started_at == null ? null : new Date(Number(row.started_at) * 1000),
                finishedAt: row.finished_at == null ? null : new Date(Number(row.finished_at) * 1000),
                lockedAt: row.locked_at,
                lockedBy: row.locked_by,
                heartbeatAt: row.heartbeat_at,
                workerPid: row.worker_pid,
                childPid: row.child_pid,
                launchProtocol: row.launch_protocol,
                hasLog: Number(row.has_log) === 1,
                logLength: Number(row.log_length ?? 0),
                logPreview: row.log_preview,
            });
        }
        return result;
    }

    private static buildMetaConditions(options: TaskRunListMetaOptions): SQL[] {
        const conditions: SQL[] = [];

        if (options.taskId !== undefined) {
            conditions.push(eq(taskRuns.taskId, options.taskId));
        }
        if (options.status !== undefined) {
            conditions.push(eq(taskRuns.status, options.status));
        }
        if (options.legacyCwd) {
            conditions.push(or(isNull(tasks.cwd), eq(tasks.cwd, ''))!);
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
                    conditions.push(sql`(${taskRuns.id} = ${numericId} OR ${taskRuns.taskId} = ${numericId} OR ${sql.join([
                        sql`${tasks.name} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${tasks.agent} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${taskRuns.model} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${taskRuns.variant} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${taskRuns.sessionId} LIKE ${escaped} ESCAPE '\\'`,
                    ], sql` OR `)})`);
                } else {
                    conditions.push(sql`(${sql.join([
                        sql`${tasks.name} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${tasks.agent} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${taskRuns.model} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${taskRuns.variant} LIKE ${escaped} ESCAPE '\\'`,
                        sql`${taskRuns.sessionId} LIKE ${escaped} ESCAPE '\\'`,
                        sql`CAST(${taskRuns.id} AS TEXT) LIKE ${escaped} ESCAPE '\\'`,
                        sql`CAST(${taskRuns.taskId} AS TEXT) LIKE ${escaped} ESCAPE '\\'`,
                    ], sql` OR `)})`);
                }
            }
        }
        return conditions;
    }

    private static metaNeedsTaskJoin(options: TaskRunListMetaOptions): boolean {
        return Boolean(options.legacyCwd)
            || options.cwd !== undefined
            || Boolean(options.search?.trim());
    }

    static async countMeta(options: TaskRunListMetaOptions = {}): Promise<number> {
        const conditions = this.buildMetaConditions(options);
        const baseQuery = this.metaNeedsTaskJoin(options)
            ? db.select({ count: sql<number>`count(*)` }).from(taskRuns).innerJoin(tasks, eq(taskRuns.taskId, tasks.id)).$dynamic()
            : db.select({ count: sql<number>`count(*)` }).from(taskRuns).$dynamic();
        const result = conditions.length > 0
            ? await baseQuery.where(and(...conditions))
            : await baseQuery;
        return Number(result[0]?.count ?? 0);
    }

    static async listMeta(options: TaskRunListMetaOptions = {}): Promise<TaskRunMeta[]> {
        const limit = options.limit ?? 50;
        const offset = options.offset ?? 0;
        const includePreview = options.includePreview ?? true;
        const conditions = this.buildMetaConditions(options);

        const selection = {
            id: taskRuns.id,
            taskId: taskRuns.taskId,
            sessionId: taskRuns.sessionId,
            model: taskRuns.model,
            variant: taskRuns.variant,
            status: taskRuns.status,
            startedAt: taskRuns.startedAt,
            finishedAt: taskRuns.finishedAt,
            lockedAt: taskRuns.lockedAt,
            lockedBy: taskRuns.lockedBy,
            heartbeatAt: taskRuns.heartbeatAt,
            workerPid: taskRuns.workerPid,
            childPid: taskRuns.childPid,
            launchProtocol: taskRuns.launchProtocol,
            hasLog: sql<number>`CASE WHEN ${taskRuns.log} IS NOT NULL AND length(${taskRuns.log}) > 0 THEN 1 ELSE 0 END`,
            logLength: sql<number>`COALESCE(length(${taskRuns.log}), 0)`,
            logPreview: includePreview
                ? sql<string | null>`CASE WHEN ${taskRuns.log} IS NULL THEN NULL WHEN ${taskRuns.status} = 'failed' THEN substr(${taskRuns.log}, -512) ELSE substr(${taskRuns.log}, 1, 512) END`
                : sql<string | null>`NULL`,
        };

        const needsTaskJoin = this.metaNeedsTaskJoin(options);
        const baseQuery = needsTaskJoin
            ? db.select(selection).from(taskRuns).innerJoin(tasks, eq(taskRuns.taskId, tasks.id)).$dynamic()
            : db.select(selection).from(taskRuns).$dynamic();

        const filteredQuery = conditions.length > 0 ? baseQuery.where(and(...conditions)) : baseQuery;
        const rows = await filteredQuery
            .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id))
            .limit(limit)
            .offset(offset);

        return rows.map((row) => ({
            id: row.id,
            taskId: row.taskId,
            sessionId: row.sessionId,
            model: row.model,
            variant: row.variant,
            status: row.status,
            startedAt: row.startedAt,
            finishedAt: row.finishedAt,
            lockedAt: row.lockedAt,
            lockedBy: row.lockedBy,
            heartbeatAt: row.heartbeatAt,
            workerPid: row.workerPid,
            childPid: row.childPid,
            launchProtocol: row.launchProtocol,
            hasLog: Number(row.hasLog) === 1,
            logLength: Number(row.logLength ?? 0),
            logPreview: row.logPreview,
        }));
    }

    static async getLogById(
        id: number,
        options: TaskRunLogOptions = {},
    ): Promise<TaskRunLogSlice | null> {
        const selection = {
            id: taskRuns.id,
            taskId: taskRuns.taskId,
            status: taskRuns.status,
            sessionId: taskRuns.sessionId,
            log: taskRuns.log,
        };
        const row = options.cwd !== undefined
            ? await db
                .select(selection)
                .from(taskRuns)
                .innerJoin(tasks, eq(taskRuns.taskId, tasks.id))
                .where(
                    options.taskId !== undefined
                        ? and(
                            eq(taskRuns.id, id),
                            eq(tasks.cwd, options.cwd),
                            eq(taskRuns.taskId, options.taskId),
                        )
                        : and(eq(taskRuns.id, id), eq(tasks.cwd, options.cwd)),
                )
                .get()
            : await db
                .select(selection)
                .from(taskRuns)
                .where(
                    options.taskId !== undefined
                        ? and(eq(taskRuns.id, id), eq(taskRuns.taskId, options.taskId))
                        : eq(taskRuns.id, id),
                )
                .get();
        if (!row) return null;

        const fullLog = row.log ?? '';
        const totalLength = fullLog.length;

        if (options.tailLines !== undefined && options.tailLines >= 0) {
            if (fullLog.length === 0) {
                return {
                    id: row.id,
                    taskId: row.taskId,
                    status: row.status,
                    sessionId: row.sessionId,
                    log: '',
                    totalLength: 0,
                    truncated: false,
                };
            }
            const lines = fullLog.split('\n');
            const truncated = lines.length > options.tailLines;
            const sliced = options.tailLines === 0 ? '' : lines.slice(-options.tailLines).join('\n');
            return {
                id: row.id,
                taskId: row.taskId,
                status: row.status,
                sessionId: row.sessionId,
                log: sliced,
                totalLength,
                truncated,
            };
        }

        if (options.tailChars !== undefined && options.tailChars >= 0) {
            const truncated = totalLength > options.tailChars;
            const sliced = options.tailChars === 0 ? '' : fullLog.slice(-options.tailChars);
            return {
                id: row.id,
                taskId: row.taskId,
                status: row.status,
                sessionId: row.sessionId,
                log: sliced,
                totalLength,
                truncated,
            };
        }

        if (options.offset !== undefined || options.limit !== undefined) {
            const start = Math.max(0, options.offset ?? 0);
            const end = options.limit !== undefined ? start + Math.max(0, options.limit) : totalLength;
            const sliced = fullLog.slice(start, end);
            return {
                id: row.id,
                taskId: row.taskId,
                status: row.status,
                sessionId: row.sessionId,
                log: sliced,
                totalLength,
                truncated: start > 0 || end < totalLength,
            };
        }

        return {
            id: row.id,
            taskId: row.taskId,
            status: row.status,
            sessionId: row.sessionId,
            log: fullLog,
            totalLength,
            truncated: false,
        };
    }

    static async getStaleRuns(heartbeatTimeoutMs: number): Promise<StaleRunInfo[]> {
        const cutoffMs = Date.now() - heartbeatTimeoutMs;
        const { tasks: tasksTable } = schema;
        const result = await db
            .select({
                runId: taskRuns.id,
                taskId: taskRuns.taskId,
                childPid: taskRuns.childPid,
                workerPid: taskRuns.workerPid,
                launchProtocol: taskRuns.launchProtocol,
                lockedBy: taskRuns.lockedBy,
                startedAt: taskRuns.startedAt,
                heartbeatAt: taskRuns.heartbeatAt,
                taskRetryCount: tasksTable.retryCount,
                taskMaxRetries: tasksTable.maxRetries,
                taskRetryBackoffMs: tasksTable.retryBackoffMs,
                taskStatus: tasksTable.status,
                taskCwd: tasksTable.cwd,
            })
            .from(taskRuns)
            .innerJoin(tasksTable, eq(taskRuns.taskId, tasksTable.id))
            .where(eq(taskRuns.status, 'running'));
        return result.filter((row) => {
            const heartbeatExpired = row.heartbeatAt == null
                ? row.startedAt == null || row.startedAt.getTime() < cutoffMs
                : row.heartbeatAt < cutoffMs;
            const ownerExited = row.workerPid != null
                && row.workerPid > 0
                && !isProcessAlive(row.workerPid);
            return heartbeatExpired || ownerExited;
        }).map((row) => ({
            runId: row.runId,
            taskId: row.taskId,
            childPid: row.childPid,
            workerPid: row.workerPid,
            launchProtocol: row.launchProtocol,
            lockedBy: row.lockedBy,
            taskRetryCount: row.taskRetryCount ?? 0,
            taskMaxRetries: row.taskMaxRetries ?? 3,
            taskRetryBackoffMs: row.taskRetryBackoffMs ?? 30000,
            taskStatus: row.taskStatus,
            taskCwd: row.taskCwd,
            ownerAlive: row.workerPid != null
                && row.workerPid > 0
                && isProcessAlive(row.workerPid),
        }));
    }

    static async listLegacyQuarantinedRuns(
        heartbeatTimeoutMs = 0,
    ): Promise<LegacyQuarantinedRun[]> {
        const staleRuns = await this.getStaleRuns(heartbeatTimeoutMs);
        return staleRuns
            .filter((row) => row.launchProtocol == null
                && row.childPid == null
            )
            .map((row) => ({
                runId: row.runId,
                taskId: row.taskId,
                taskStatus: row.taskStatus,
                taskCwd: row.taskCwd,
                workerPid: row.workerPid,
                ownerAlive: row.ownerAlive,
            }));
    }

    static async abandonLegacyRun(runId: number): Promise<AbandonedLegacyRun | null> {
        return db.transaction((tx) => {
            const current = tx
                .select({
                    runId: taskRuns.id,
                    taskId: taskRuns.taskId,
                    runStatus: taskRuns.status,
                    taskStatus: tasks.status,
                    workerPid: taskRuns.workerPid,
                    childPid: taskRuns.childPid,
                    launchProtocol: taskRuns.launchProtocol,
                    log: taskRuns.log,
                })
                .from(taskRuns)
                .innerJoin(tasks, eq(taskRuns.taskId, tasks.id))
                .where(eq(taskRuns.id, runId))
                .get();
            if (!current) return null;
            if (current.runStatus !== 'running') {
                throw new LegacyRunAbandonConflictError(`run #${runId} 已不是 running 状态`);
            }
            if (current.launchProtocol != null) {
                throw new LegacyRunAbandonConflictError(
                    `run #${runId} 使用未知或受管协议 ${current.launchProtocol}，禁止人工 abandon`,
                );
            }
            if (current.childPid != null) {
                throw new LegacyRunAbandonConflictError(
                    `run #${runId} 已记录 child PID ${current.childPid}，必须由 Worker/Watchdog 确认受管进程组排空`,
                );
            }
            if (current.workerPid != null && isProcessAlive(current.workerPid)) {
                throw new LegacyRunAbandonConflictError(
                    `run #${runId} 的 owner PID ${current.workerPid} 仍存活`,
                );
            }
            if (current.taskStatus !== 'cancelled') {
                throw new LegacyRunAbandonConflictError(
                    `任务 #${current.taskId} 必须先取消并保持 cancelled 状态`,
                );
            }

            const note = '操作员已确认旧版无 PID 执行不存在，并通过 run abandon 关闭隔离记录';
            const updated = tx
                .update(taskRuns)
                .set({
                    status: 'failed',
                    finishedAt: new Date(),
                    log: current.log ? `${current.log}\n${note}` : note,
                })
                .where(and(eq(taskRuns.id, runId), eq(taskRuns.status, 'running')))
                .returning({ id: taskRuns.id })
                .get();
            if (!updated) {
                throw new LegacyRunAbandonConflictError(`run #${runId} 状态已被其他操作改变`);
            }
            return {
                runId,
                taskId: current.taskId,
                runStatus: 'failed',
                taskStatus: 'cancelled',
            };
        }, { behavior: 'immediate' });
    }

    static async getRunningRunByTaskId(taskId: number): Promise<TaskRun | null> {
        const result = await db
            .select()
            .from(taskRuns)
            .where(and(eq(taskRuns.taskId, taskId), eq(taskRuns.status, 'running')))
            .orderBy(desc(taskRuns.startedAt), desc(taskRuns.id))
            .limit(1);
        return result[0] || null;
    }

    static async deleteByTaskIds(taskIds: number[]): Promise<number> {
        if (taskIds.length === 0) return 0;
        const result = await db
            .delete(taskRuns)
            .where(inArray(taskRuns.taskId, taskIds))
            .returning();
        return result.length;
    }

    static async getAllRunningRuns(): Promise<TaskRun[]> {
        return await db
            .select()
            .from(taskRuns)
            .where(eq(taskRuns.status, 'running'));
    }
}
