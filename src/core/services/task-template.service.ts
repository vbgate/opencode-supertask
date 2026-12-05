import { db, schema } from '@core/db';
import { and, eq, desc, sql } from 'drizzle-orm';
import type { TaskTemplate, NewTaskTemplate, ScheduleType } from '@core/db/schema';
import { getNextCronRun, isValidCronExpr } from '@core/cron-parser';
import { normalizeTaskBatchId } from '@core/task-batch';
import { normalizeModelVariant } from '@core/model-variant';
import { normalizeTaskMetadata } from '@core/metadata';
import { validateCommonTaskFields, validateIntegerField } from './task.service';

const { taskTemplates } = schema;

export type TaskTemplateUpdate = Pick<TaskTemplate,
    'name' | 'agent' | 'model' | 'prompt' | 'cwd' | 'category' | 'importance' | 'urgency'
    | 'batchId' | 'scheduleType' | 'cronExpr' | 'intervalMs' | 'runAt' | 'maxInstances'
    | 'maxRetries' | 'retryBackoffMs' | 'timeoutMs'
> & { variant?: string | null; metadata?: string | null };

export interface TaskTemplateListOptions {
    cwd?: string;
    enabled?: boolean;
    limit?: number;
    offset?: number;
}

export class TaskTemplateService {
    static async create(data: NewTaskTemplate): Promise<TaskTemplate> {
        const normalizedData = {
            ...data,
            batchId: normalizeTaskBatchId(data.batchId),
            variant: normalizeModelVariant(data.variant),
            metadata: normalizeTaskMetadata(data.metadata) ?? null,
        };
        this.validate(normalizedData);
        const now = Date.now();
        const nextRunAt = normalizedData.nextRunAt ?? this.calculateNextRunAt(
            normalizedData.scheduleType as ScheduleType,
            {
                cronExpr: normalizedData.cronExpr ?? null,
                intervalMs: normalizedData.intervalMs ?? null,
                runAt: normalizedData.runAt ?? null,
            },
            now,
        );
        const result = await db
            .insert(taskTemplates)
            .values({ ...normalizedData, nextRunAt, createdAt: now, updatedAt: now })
            .returning();
        return result[0];
    }

    private static validate(data: NewTaskTemplate): void {
        validateCommonTaskFields(data);

        const scheduleType = data.scheduleType as ScheduleType;
        if (!['cron', 'delayed', 'recurring'].includes(scheduleType)) {
            throw new Error('scheduleType 必须是 cron、delayed 或 recurring');
        }
        if (scheduleType === 'cron' && (!data.cronExpr || !isValidCronExpr(data.cronExpr))) {
            throw new Error('cronExpr 缺失或格式无效');
        }
        if (scheduleType === 'recurring' && (!Number.isInteger(data.intervalMs) || (data.intervalMs ?? 0) <= 0)) {
            throw new Error('intervalMs 必须是正整数');
        }
        if (scheduleType === 'delayed' && (!Number.isInteger(data.runAt) || (data.runAt ?? 0) <= 0)) {
            throw new Error('runAt 必须是正整数时间戳');
        }

        validateIntegerField('maxInstances', data.maxInstances, 1, 1000);
    }

    static async list(limit = 50, offset = 0): Promise<TaskTemplate[]> {
        return await db
            .select()
            .from(taskTemplates)
            .orderBy(desc(taskTemplates.createdAt), desc(taskTemplates.id))
            .limit(limit)
            .offset(offset);
    }

    static async listFiltered(options: TaskTemplateListOptions = {}): Promise<TaskTemplate[]> {
        const conditions = [];
        if (options.cwd) conditions.push(eq(taskTemplates.cwd, options.cwd));
        if (options.enabled !== undefined) conditions.push(eq(taskTemplates.enabled, options.enabled));
        let query = db
            .select()
            .from(taskTemplates)
            .$dynamic();
        if (conditions.length > 0) query = query.where(and(...conditions));
        query = query.orderBy(desc(taskTemplates.enabled), desc(taskTemplates.id));
        if (options.limit) query = query.limit(options.limit);
        if (options.offset) query = query.offset(options.offset);
        return await query;
    }

    static async countFiltered(
        options: Pick<TaskTemplateListOptions, 'cwd' | 'enabled'> = {},
    ): Promise<number> {
        const conditions = [];
        if (options.cwd) conditions.push(eq(taskTemplates.cwd, options.cwd));
        if (options.enabled !== undefined) conditions.push(eq(taskTemplates.enabled, options.enabled));
        let query = db
            .select({ count: sql<number>`count(*)` })
            .from(taskTemplates)
            .$dynamic();
        if (conditions.length > 0) query = query.where(and(...conditions));
        const row = await query.get();
        return Number(row?.count ?? 0);
    }

    static async stats(): Promise<{ total: number; enabled: number; disabled: number }> {
        const result = await db.select({
            total: sql<number>`count(*)`,
            enabled: sql<number>`sum(case when ${taskTemplates.enabled} = 1 then 1 else 0 end)`,
        }).from(taskTemplates);
        const total = Number(result[0]?.total ?? 0);
        const enabled = Number(result[0]?.enabled ?? 0);
        return { total, enabled, disabled: total - enabled };
    }

    static async getById(id: number): Promise<TaskTemplate | null> {
        const result = await db.select().from(taskTemplates).where(eq(taskTemplates.id, id));
        return result[0] || null;
    }

    static async update(id: number, data: TaskTemplateUpdate): Promise<TaskTemplate | null> {
        const normalizedData = {
            ...data,
            batchId: normalizeTaskBatchId(data.batchId) ?? null,
            ...(data.variant === undefined
                ? {}
                : { variant: normalizeModelVariant(data.variant) ?? null }),
            ...(data.metadata === undefined
                ? {}
                : { metadata: normalizeTaskMetadata(data.metadata) ?? null }),
        };
        this.validate(normalizedData);
        const now = Date.now();
        const nextRunAt = this.calculateNextRunAt(
            normalizedData.scheduleType as ScheduleType,
            normalizedData,
            now,
        );

        return db.transaction((tx) => {
            const existing = tx
                .select({ id: taskTemplates.id })
                .from(taskTemplates)
                .where(eq(taskTemplates.id, id))
                .limit(1)
                .get();
            if (!existing) return null;

            return tx
                .update(taskTemplates)
                .set({ ...normalizedData, nextRunAt, updatedAt: now })
                .where(eq(taskTemplates.id, id))
                .returning()
                .get() ?? null;
        }, { behavior: 'immediate' });
    }

    static async enable(id: number): Promise<TaskTemplate | null> {
        return db.transaction((tx) => {
            const template = tx
                .select()
                .from(taskTemplates)
                .where(eq(taskTemplates.id, id))
                .limit(1)
                .get();
            if (!template) return null;

            // 禁用期间错过的 cron/recurring 触发点不补跑：否则重新启用会在任意时刻立即执行一次。
            // delayed 是一次性计划，保留原定时间（已过期则按用户重新启用的意图立即执行）。
            const stale = template.nextRunAt != null
                && template.nextRunAt <= Date.now()
                && template.scheduleType !== 'delayed';
            const nextRunAt = template.nextRunAt != null && !stale
                ? template.nextRunAt
                : this.calculateNextRunAt(template.scheduleType as ScheduleType, template);
            if (nextRunAt == null) {
                throw new Error(`模板 #${id} 无法计算下一次执行时间，已保持禁用`);
            }

            return tx
                .update(taskTemplates)
                .set({ enabled: true, nextRunAt, updatedAt: Date.now() })
                .where(eq(taskTemplates.id, id))
                .returning()
                .get() ?? null;
        }, { behavior: 'immediate' });
    }

    static async disable(id: number): Promise<TaskTemplate | null> {
        const result = await db
            .update(taskTemplates)
            .set({ enabled: false, updatedAt: Date.now() })
            .where(eq(taskTemplates.id, id))
            .returning();
        return result[0] || null;
    }

    static async delete(id: number): Promise<boolean> {
        const result = await db.delete(taskTemplates).where(eq(taskTemplates.id, id)).returning();
        return result.length > 0;
    }

    static async deleteExpiredDelayed(
        retentionDays: number,
        shouldStop: () => boolean = () => false,
    ): Promise<number> {
        const cutoffMs = Date.now() - retentionDays * 86_400_000;
        const batchSize = 500;
        let deletedTotal = 0;

        while (!shouldStop()) {
            const deleted = db.transaction((tx) => tx
                .delete(taskTemplates)
                .where(and(
                    sql`${taskTemplates.id} IN (
                        SELECT candidate.id
                        FROM task_templates AS candidate
                        WHERE candidate.schedule_type = 'delayed'
                          AND candidate.enabled = 0
                          AND candidate.last_run_at IS NOT NULL
                          AND candidate.last_run_at < ${cutoffMs}
                          AND NOT EXISTS (
                              SELECT 1 FROM tasks AS active_task
                              WHERE active_task.template_id = candidate.id
                                AND (
                                    active_task.status IN ('pending', 'running')
                                    OR (
                                        active_task.status = 'failed'
                                        AND active_task.retry_count <= active_task.max_retries
                                    )
                                )
                          )
                          AND NOT EXISTS (
                              SELECT 1
                              FROM task_runs AS active_run
                              INNER JOIN tasks AS run_task ON run_task.id = active_run.task_id
                              WHERE run_task.template_id = candidate.id
                                AND active_run.status = 'running'
                          )
                        ORDER BY candidate.last_run_at, candidate.id
                        LIMIT ${batchSize}
                    )`,
                ))
                .returning({ id: taskTemplates.id })
                .all()
                .length, { behavior: 'immediate' });
            if (deleted === 0) break;
            deletedTotal += deleted;
            await Bun.sleep(0);
        }

        return deletedTotal;
    }

    /**
     * Scheduler 触发或跳过一次后的下一个触发点。recurring 以原计划时间为锚点前进整数个间隔，
     * 调度延迟不会逐次累积漂移；离线期间错过的多个周期直接跳过而不是逐个补跑。
     */
    static nextRunAfterScheduledSlot(
        template: Pick<TaskTemplate, 'scheduleType' | 'cronExpr' | 'intervalMs' | 'runAt' | 'nextRunAt'>,
        nowMs: number,
    ): number | null {
        const slot = template.nextRunAt;
        if (template.scheduleType !== 'recurring' || !template.intervalMs || slot == null || slot > nowMs) {
            return this.calculateNextRunAt(template.scheduleType as ScheduleType, template, nowMs);
        }
        return slot + (Math.floor((nowMs - slot) / template.intervalMs) + 1) * template.intervalMs;
    }

    static calculateNextRunAt(
        scheduleType: ScheduleType,
        template: {
            cronExpr: string | null;
            intervalMs: number | null;
            runAt: number | null;
        },
        afterMs?: number,
    ): number | null {
        const base = afterMs ?? Date.now();

        switch (scheduleType) {
            case 'cron': {
                if (!template.cronExpr || !isValidCronExpr(template.cronExpr)) return null;
                return getNextCronRun(template.cronExpr, base);
            }
            case 'recurring': {
                if (!template.intervalMs) return null;
                return base + template.intervalMs;
            }
            case 'delayed': {
                return template.runAt ?? null;
            }
            default:
                return null;
        }
    }
}
