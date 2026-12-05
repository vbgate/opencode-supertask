export interface RunCommandMetadata {
    executable: string;
    args: string[];
    cwd: string;
}

export interface RunCommandPresentation {
    cwd: string;
    command: string;
}

export interface RunToolCall {
    id: string | null;
    tool: string;
    status: string;
    inputSummary: string | null;
    error: string | null;
    durationMs: number | null;
}

export interface RunTokenUsage {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
}

export interface RunLogPresentation {
    command: RunCommandPresentation | null;
    text: string;
    errors: string[];
    tools: string[];
    toolCalls: RunToolCall[];
    steps: number;
    tokens: RunTokenUsage | null;
    cost: number | null;
    finishReason: string | null;
}

const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_]+$/;

export function isValidSessionId(value: string | null | undefined): value is string {
    return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

export function maskSessionId(value: string | null | undefined): string {
    return isValidSessionId(value) ? `${value.slice(4, 7)}***${value.slice(-3)}` : '—';
}

export function shellQuote(value: string): string {
    if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
    return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function sessionCommand(
    value: string,
    context: { executable: string; cwd: string | null },
): string {
    if (!isValidSessionId(value)) throw new Error('session unavailable');
    const resume = `${shellQuote(context.executable)} --session ${value}`;
    return context.cwd ? `cd ${shellQuote(context.cwd)} && ${resume}` : resume;
}

function recordValue(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function finiteNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseRunCommandMetadata(parsed: Record<string, unknown>): RunCommandMetadata | null {
    if (parsed.type !== 'supertask_command') return null;
    const executable = typeof parsed.executable === 'string' ? parsed.executable : null;
    const cwd = typeof parsed.cwd === 'string' ? parsed.cwd : null;
    const args = Array.isArray(parsed.args) && parsed.args.every((item) => typeof item === 'string')
        ? parsed.args as string[]
        : null;
    return executable && cwd && args ? { executable, args, cwd } : null;
}

/** 1.x: `{ name, data: { message } }`；2.x: `{ type, message }`；工具错误可能是字符串。 */
function eventErrorMessage(value: unknown): string | null {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed || null;
    }
    const error = recordValue(value);
    if (!error) return null;
    const data = recordValue(error.data);
    const message = typeof error.message === 'string' ? error.message.trim()
        : typeof data?.message === 'string' ? data.message.trim() : null;
    const kind = typeof error.name === 'string' ? error.name.trim()
        : typeof error.type === 'string' ? error.type.trim() : null;
    if (message && kind) return `${kind}: ${message}`;
    return message || kind || null;
}

function truncateInline(value: string, maxLength = 120): string {
    const normalized = value.replace(/\s+/g, ' ').trim();
    if (normalized.length <= maxLength) return normalized;
    return `${normalized.slice(0, maxLength - 1)}…`;
}

function summarizeToolInput(input: unknown): string | null {
    if (input === null || input === undefined) return null;
    if (typeof input === 'string') {
        const trimmed = input.trim();
        return trimmed ? truncateInline(trimmed) : null;
    }
    const obj = recordValue(input);
    if (!obj) return null;
    const preferredKeys = [
        'command',
        'filePath',
        'file_path',
        'path',
        'pattern',
        'query',
        'url',
        'description',
        'name',
        'prompt',
    ];
    for (const key of preferredKeys) {
        const val = obj[key];
        if (typeof val === 'string' && val.trim()) {
            return truncateInline(val);
        }
    }
    const entries = Object.entries(obj)
        .filter(([, val]) => val !== undefined && val !== null && val !== '')
        .slice(0, 3)
        .map(([key, val]) => {
            if (typeof val === 'string') return `${key}=${truncateInline(val, 40)}`;
            if (typeof val === 'number' || typeof val === 'boolean') return `${key}=${String(val)}`;
            return `${key}=…`;
        });
    return entries.length > 0 ? truncateInline(entries.join(', ')) : null;
}

export function findRunCommandMetadata(log: string | null): RunCommandMetadata | null {
    for (const line of log?.split('\n') ?? []) {
        if (!line.includes('supertask_command')) continue;
        try {
            const parsed = recordValue(JSON.parse(line.trim()) as unknown);
            const metadata = parsed ? parseRunCommandMetadata(parsed) : null;
            if (metadata) return metadata;
        } catch {
            continue;
        }
    }
    return null;
}

export function presentRunLog(log: string, includeErrors = true): RunLogPresentation {
    let command: RunCommandPresentation | null = null;
    const textParts: string[] = [];
    const errors: string[] = [];
    const tools: string[] = [];
    const toolCalls: RunToolCall[] = [];
    let steps = 0;
    let hasTokens = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let hasCost = false;
    let totalCost = 0;
    let finishReason: string | null = null;

    for (const line of log.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: Record<string, unknown> | null = null;
        try {
            parsed = recordValue(JSON.parse(trimmed) as unknown);
        } catch {
            if (includeErrors) errors.push(line);
            continue;
        }
        if (!parsed) continue;

        if (parsed.type === 'supertask_command') {
            const metadata: RunCommandMetadata | null = command ? null : parseRunCommandMetadata(parsed);
            if (metadata) {
                command = {
                    cwd: metadata.cwd,
                    command: `cd ${shellQuote(metadata.cwd)} && ${[metadata.executable, ...metadata.args].map(shellQuote).join(' ')}`,
                };
            }
            continue;
        }

        const part = recordValue(parsed.part);
        const eventType = typeof parsed.type === 'string' ? parsed.type : '';
        const partType = typeof part?.type === 'string' ? part.type : '';

        const text = typeof part?.text === 'string'
            ? part.text
            : typeof parsed.text === 'string' ? parsed.text : null;
        if (text && (eventType === 'text' || partType === 'text')) {
            textParts.push(text);
        }

        const tool = typeof part?.tool === 'string'
            ? part.tool
            : typeof parsed.tool === 'string' ? parsed.tool : null;
        if (tool && (eventType === 'tool_use' || partType === 'tool')) {
            tools.push(tool);
            const state = recordValue(part?.state) ?? recordValue(parsed.state);
            const status = typeof state?.status === 'string' ? state.status : 'completed';
            const toolError = eventErrorMessage(state?.error);
            const time = recordValue(state?.time);
            const startMs = finiteNumber(time?.start);
            const endMs = finiteNumber(time?.end);
            const durationMs = startMs !== null && endMs !== null && endMs >= startMs
                ? Math.round(endMs - startMs)
                : null;
            const callId = typeof part?.id === 'string'
                ? part.id
                : typeof part?.callID === 'string' ? part.callID : null;

            toolCalls.push({
                id: callId,
                tool,
                status,
                inputSummary: summarizeToolInput(state?.input ?? part?.input),
                error: toolError,
                durationMs,
            });

            if (includeErrors && (status === 'error' || toolError !== null)) {
                const formatted = toolError ? `${tool}: ${toolError}` : `${tool}: error`;
                errors.push(formatted);
            }
        }

        if (eventType === 'step_finish' || partType === 'step-finish') {
            steps += 1;
            const source = part ?? parsed;
            if (typeof source.reason === 'string' && source.reason.trim()) {
                finishReason = source.reason.trim();
            }
            const cost = finiteNumber(source.cost);
            if (cost !== null) {
                hasCost = true;
                totalCost += cost;
            }
            const tokens = recordValue(source.tokens);
            if (tokens) {
                const inp = finiteNumber(tokens.input) ?? 0;
                const out = finiteNumber(tokens.output) ?? 0;
                const reas = finiteNumber(tokens.reasoning) ?? 0;
                const cache = recordValue(tokens.cache);
                const cRead = finiteNumber(cache?.read) ?? 0;
                const cWrite = finiteNumber(cache?.write) ?? 0;
                hasTokens = true;
                inputTokens += inp;
                outputTokens += out;
                reasoningTokens += reas;
                cacheReadTokens += cRead;
                cacheWriteTokens += cWrite;
            }
        }

        const error = eventErrorMessage(parsed.error) ?? eventErrorMessage(part?.error);
        if (error && includeErrors) errors.push(error);
    }

    const tokens: RunTokenUsage | null = hasTokens
        ? {
            input: inputTokens,
            output: outputTokens,
            reasoning: reasoningTokens,
            cacheRead: cacheReadTokens,
            cacheWrite: cacheWriteTokens,
            total: inputTokens + outputTokens + reasoningTokens + cacheReadTokens + cacheWriteTokens,
        }
        : null;

    return {
        command,
        text: textParts.join('\n').trim(),
        errors: [...new Set(errors)],
        tools,
        toolCalls,
        steps,
        tokens,
        cost: hasCost ? Number(totalCost.toFixed(6)) : null,
        finishReason,
    };
}

export function extractFirstErrorSummary(log: string | null | undefined, maxLength = 140): string | null {
    if (!log) return null;
    const structuredErrors: string[] = [];
    const rawLines: string[] = [];
    const textParts: string[] = [];

    for (const line of log.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: Record<string, unknown> | null = null;
        try {
            parsed = recordValue(JSON.parse(trimmed) as unknown);
        } catch {
            if (!trimmed.startsWith('{"type":"supertask_command"')) {
                rawLines.push(trimmed);
            }
            continue;
        }
        if (!parsed || parsed.type === 'supertask_command') continue;

        const part = recordValue(parsed.part);
        const eventType = typeof parsed.type === 'string' ? parsed.type : '';
        const partType = typeof part?.type === 'string' ? part.type : '';

        const tool = typeof part?.tool === 'string'
            ? part.tool
            : typeof parsed.tool === 'string' ? parsed.tool : null;
        if (tool && (eventType === 'tool_use' || partType === 'tool')) {
            const state = recordValue(part?.state) ?? recordValue(parsed.state);
            const status = typeof state?.status === 'string' ? state.status : 'completed';
            const toolError = eventErrorMessage(state?.error);
            if (status === 'error' || toolError !== null) {
                structuredErrors.push(toolError ? `${tool}: ${toolError}` : `${tool}: error`);
            }
        }

        const error = eventErrorMessage(parsed.error) ?? eventErrorMessage(part?.error);
        if (error) structuredErrors.push(error);

        const text = typeof part?.text === 'string'
            ? part.text
            : typeof parsed.text === 'string' ? parsed.text : null;
        if (text && (eventType === 'text' || partType === 'text')) {
            textParts.push(text);
        }
    }

    if (structuredErrors.length > 0) {
        return truncateInline(structuredErrors[0], maxLength);
    }
    if (rawLines.length > 0) {
        const nonJsonFragment = rawLines.find((line) => !line.startsWith('"') && !line.endsWith('"}') && !line.endsWith(']}'));
        return truncateInline(nonJsonFragment ?? rawLines[0], maxLength);
    }
    if (textParts.length > 0) {
        const firstLine = textParts.join('\n').split('\n').find((line) => line.trim().length > 0);
        if (firstLine) return truncateInline(firstLine, maxLength);
    }
    return null;
}
