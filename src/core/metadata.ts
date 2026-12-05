const MAX_METADATA_BYTES = 16 * 1024;

export type TaskMetadata = Record<string, unknown>;

/**
 * 归一化调用方传入的不透明元数据（支持 JSON 对象或 JSON 对象字符串）。
 * - undefined: 表示调用方未显式传入（更新时保持原值）
 * - null / 空字符串: 清空元数据
 * - 合法非数组 JSON 对象: 序列化为紧凑 JSON 字符串，限制最大 16KB
 */
export function normalizeTaskMetadata(input: unknown): string | null | undefined {
    if (input === undefined) return undefined;
    if (input === null || input === '') return null;

    let parsed: unknown = input;
    if (typeof input === 'string') {
        const trimmed = input.trim();
        if (!trimmed) return null;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            throw new Error('metadata 必须是合法的 JSON 对象');
        }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('metadata 必须是 JSON 对象');
    }

    const serialized = JSON.stringify(parsed);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_METADATA_BYTES) {
        throw new Error(`metadata 大小不能超过 ${MAX_METADATA_BYTES} 字节`);
    }
    return serialized;
}

/** 安全反序列化库中存储的 metadata 字段；无效 JSON 返回 null，不抛出异常。 */
export function parseTaskMetadata(raw: string | null | undefined): TaskMetadata | null {
    if (!raw || typeof raw !== 'string') return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return parsed as TaskMetadata;
    } catch {
        return null;
    }
}
