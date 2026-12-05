import type { NewTask } from '@core/db/schema';
import { parseDuration } from '@core/duration';
import { normalizeTaskMetadata } from '@core/metadata';
import type { EditableTaskUpdate, TaskCloneOverrides } from '@core/services/task.service';
import type { TaskTemplateUpdate } from '@core/services/task-template.service';

interface FieldReaders {
    input: Record<string, unknown>;
    requiredString: (name: string) => string;
    optionalString: (name: string, fallback?: string | null) => string | null;
    integer: (name: string, fallback: number | null) => number | null;
    duration: (name: string, fallback: string | null, allowZero?: boolean) => number | null;
}

function createFieldReaders(value: unknown): FieldReaders {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('请求内容必须是对象');
    }
    const input = value as Record<string, unknown>;
    const requiredString = (name: string): string => {
        const field = input[name];
        if (typeof field !== 'string' || !field.trim()) throw new Error(`${name} 不能为空`);
        return field.trim();
    };
    const optionalString = (name: string, fallback: string | null = null): string | null => {
        const field = input[name];
        if (field === undefined || field === null || field === '') return fallback;
        if (typeof field !== 'string') throw new Error(`${name} 必须是字符串`);
        return field.trim() || fallback;
    };
    const integer = (name: string, fallback: number | null): number | null => {
        const field = input[name];
        if (field === undefined || field === null || field === '') return fallback;
        if (typeof field !== 'number' || !Number.isSafeInteger(field)) {
            throw new Error(`${name} 必须是整数`);
        }
        return field;
    };
    const duration = (name: string, fallback: string | null, allowZero = false): number | null => {
        const raw = optionalString(name, fallback);
        if (raw === null) return null;
        if (allowZero && raw === '0') return 0;
        if (Number.isFinite(Number(raw))) {
            throw new Error(`${name} 必须带时间单位，请使用 30s、5min、1h 或 2d`);
        }
        const milliseconds = parseDuration(raw);
        if (milliseconds === null || !Number.isSafeInteger(milliseconds)) {
            throw new Error(`${name} 格式无效，请使用 30s、5min、1h 或 2d`);
        }
        return milliseconds;
    };
    return { input, requiredString, optionalString, integer, duration };
}

export function parseTaskPayload(value: unknown): NewTask {
    const { input, requiredString, optionalString, integer, duration } = createFieldReaders(value);
    const dependsOn = integer('dependsOn', null);
    if (dependsOn !== null && dependsOn <= 0) {
        throw new Error('dependsOn 必须是正整数');
    }

    return {
        name: requiredString('name'),
        cwd: requiredString('cwd'),
        agent: requiredString('agent'),
        model: optionalString('model', 'default'),
        variant: Object.hasOwn(input, 'variant') ? optionalString('variant') : undefined,
        prompt: requiredString('prompt'),
        category: optionalString('category', 'general'),
        batchId: optionalString('batchId'),
        dependsOn,
        importance: integer('importance', 3),
        urgency: integer('urgency', 3),
        maxRetries: integer('maxRetries', 3),
        retryBackoffMs: duration('retryBackoff', '30s', true),
        timeoutMs: duration('timeout', null),
        ...(Object.hasOwn(input, 'metadata') ? { metadata: normalizeTaskMetadata(input.metadata) } : {}),
    };
}

export function editableTaskPayload(input: NewTask): EditableTaskUpdate {
    return {
        name: input.name,
        agent: input.agent,
        model: input.model ?? 'default',
        ...(input.variant === undefined ? {} : { variant: input.variant }),
        prompt: input.prompt,
        category: input.category ?? 'general',
        batchId: input.batchId ?? null,
        importance: input.importance ?? 3,
        urgency: input.urgency ?? 3,
        maxRetries: input.maxRetries ?? 3,
        retryBackoffMs: input.retryBackoffMs ?? 30_000,
        timeoutMs: input.timeoutMs ?? null,
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    };
}

export function parseCloneOverrides(value: unknown): TaskCloneOverrides {
    if (value === null || value === undefined) return {};
    const { input, optionalString, integer, duration } = createFieldReaders(value);
    const overrides: TaskCloneOverrides = {};

    if (Object.hasOwn(input, 'name')) {
        const name = optionalString('name');
        if (!name) throw new Error('name 不能为空');
        overrides.name = name;
    }
    if (Object.hasOwn(input, 'agent')) {
        const agent = optionalString('agent');
        if (!agent) throw new Error('agent 不能为空');
        overrides.agent = agent;
    }
    if (Object.hasOwn(input, 'prompt')) {
        const prompt = optionalString('prompt');
        if (!prompt) throw new Error('prompt 不能为空');
        overrides.prompt = prompt;
    }
    if (Object.hasOwn(input, 'model')) {
        overrides.model = optionalString('model', 'default') ?? 'default';
    }
    if (Object.hasOwn(input, 'variant')) {
        overrides.variant = optionalString('variant');
    }
    if (Object.hasOwn(input, 'cwd')) {
        const cwd = optionalString('cwd');
        if (!cwd) throw new Error('cwd 不能为空');
        overrides.cwd = cwd;
    }
    if (Object.hasOwn(input, 'category')) {
        overrides.category = optionalString('category', 'general') ?? 'general';
    }
    if (Object.hasOwn(input, 'batchId')) {
        overrides.batchId = optionalString('batchId');
    }
    if (Object.hasOwn(input, 'dependsOn')) {
        const dep = integer('dependsOn', null);
        if (dep !== null && dep <= 0) throw new Error('dependsOn 必须是正整数');
        overrides.dependsOn = dep;
    }
    if (Object.hasOwn(input, 'importance')) {
        const imp = integer('importance', null);
        if (imp !== null) overrides.importance = imp;
    }
    if (Object.hasOwn(input, 'urgency')) {
        const urg = integer('urgency', null);
        if (urg !== null) overrides.urgency = urg;
    }
    if (Object.hasOwn(input, 'maxRetries')) {
        const mr = integer('maxRetries', null);
        if (mr !== null) overrides.maxRetries = mr;
    }
    if (Object.hasOwn(input, 'retryBackoff')) {
        const rb = duration('retryBackoff', null, true);
        if (rb !== null) overrides.retryBackoffMs = rb;
    }
    if (Object.hasOwn(input, 'timeout')) {
        overrides.timeoutMs = duration('timeout', null);
    }
    if (Object.hasOwn(input, 'metadata')) {
        overrides.metadata = normalizeTaskMetadata(input.metadata);
    }
    return overrides;
}

export function parseTemplatePayload(value: unknown): TaskTemplateUpdate {
    const { input, requiredString, optionalString, integer, duration } = createFieldReaders(value);
    const scheduleType = requiredString('scheduleType');
    if (!['cron', 'delayed', 'recurring'].includes(scheduleType)) {
        throw new Error('scheduleType 必须是 cron、delayed 或 recurring');
    }

    return {
        name: requiredString('name'),
        agent: requiredString('agent'),
        model: optionalString('model', 'default'),
        variant: Object.hasOwn(input, 'variant') ? optionalString('variant') : undefined,
        prompt: requiredString('prompt'),
        cwd: requiredString('cwd'),
        category: optionalString('category', 'general'),
        importance: integer('importance', 3),
        urgency: integer('urgency', 3),
        batchId: optionalString('batchId'),
        scheduleType,
        cronExpr: scheduleType === 'cron' ? requiredString('cronExpr') : null,
        intervalMs: scheduleType === 'recurring' ? duration('interval', null) : null,
        runAt: scheduleType === 'delayed' ? integer('runAt', null) : null,
        maxInstances: integer('maxInstances', 1),
        maxRetries: integer('maxRetries', 3),
        retryBackoffMs: duration('retryBackoff', '30s', true),
        timeoutMs: duration('timeout', null),
        ...(Object.hasOwn(input, 'metadata') ? { metadata: normalizeTaskMetadata(input.metadata) } : {}),
    };
}

export function parseIdArray(value: unknown): number[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > 500) {
        throw new Error('ids 必须包含 1 到 500 个正整数');
    }
    const ids: number[] = [];
    for (const item of value) {
        if (typeof item !== 'number' || !Number.isSafeInteger(item) || item <= 0) {
            throw new Error('ids 必须全部为正整数');
        }
        ids.push(item);
    }
    return [...new Set(ids)];
}
