export type GatewayEventType =
    | 'task:changed'
    | 'template:changed'
    | 'run:started'
    | 'run:log'
    | 'run:finished'
    | 'health:changed';

export type RunLogStream = 'stdout' | 'stderr';

export interface TaskChangedEvent {
    type: 'task:changed';
    ts: number;
    taskId?: number;
    taskIds?: number[];
    cwd?: string | null;
    broadcast?: boolean;
    status?: string | null;
    reason?: string;
}

export interface TemplateChangedEvent {
    type: 'template:changed';
    ts: number;
    templateId?: number;
    cwd?: string | null;
    broadcast?: boolean;
    reason?: string;
}

export interface RunStartedEvent {
    type: 'run:started';
    ts: number;
    runId: number;
    taskId: number;
    cwd?: string | null;
    model?: string | null;
    variant?: string | null;
}

export interface RunLogEvent {
    type: 'run:log';
    ts: number;
    runId: number;
    taskId: number;
    stream: RunLogStream;
    line: string;
    seq: number;
}

export interface RunFinishedEvent {
    type: 'run:finished';
    ts: number;
    runId: number;
    taskId: number;
    status: 'done' | 'failed';
    taskStatus?: string | null;
    cwd?: string | null;
}

export interface HealthChangedEvent {
    type: 'health:changed';
    ts: number;
    component?: string;
    healthy?: boolean;
}

export type GatewayEvent =
    | TaskChangedEvent
    | TemplateChangedEvent
    | RunStartedEvent
    | RunLogEvent
    | RunFinishedEvent
    | HealthChangedEvent;

export interface SubscribeOptions {
    excludeRunLogs?: boolean;
    types?: readonly GatewayEventType[];
}

export interface RunLogSubscription {
    snapshot: RunLogEvent[];
    active: boolean;
    finished: boolean;
    unsubscribe: () => void;
}

export interface RunLogSnapshot {
    active: boolean;
    finished: boolean;
    lines: RunLogEvent[];
}

const RUN_LOG_BUFFER_MAX_BYTES = 64 * 1024;
const RUN_LOG_BUFFER_MAX_LINES = 2_000;
const FINISHED_BUFFER_TTL_MS = 30_000;

interface BufferedLogEntry {
    event: RunLogEvent;
    bytes: number;
}

interface RunLogBuffer {
    taskId: number;
    entries: BufferedLogEntry[];
    head: number;
    totalBytes: number;
    nextSeq: number;
    finished: boolean;
    cleanupTimer: ReturnType<typeof setTimeout> | null;
}

interface GlobalSubscriber {
    listener: (event: GatewayEvent) => void;
    excludeRunLogs: boolean;
    types: Set<GatewayEventType> | null;
}

type RunSubscriber = (event: RunLogEvent | RunFinishedEvent) => void;
type WakeHandler = (reason?: string) => void;

export class GatewayEventBus {
    private readonly globalSubscribers = new Set<GlobalSubscriber>();
    private readonly runSubscribers = new Map<number, Set<RunSubscriber>>();
    private readonly runBuffers = new Map<number, RunLogBuffer>();
    private readonly wakeHandlers = new Set<WakeHandler>();

    constructor(
        private readonly maxBufferBytes = RUN_LOG_BUFFER_MAX_BYTES,
        private readonly maxBufferLines = RUN_LOG_BUFFER_MAX_LINES,
        private readonly finishedBufferTtlMs = FINISHED_BUFFER_TTL_MS,
    ) {}

    subscribe(
        listener: (event: GatewayEvent) => void,
        options: SubscribeOptions = {},
    ): () => void {
        const subscriber: GlobalSubscriber = {
            listener,
            excludeRunLogs: options.excludeRunLogs ?? false,
            types: options.types ? new Set(options.types) : null,
        };
        this.globalSubscribers.add(subscriber);
        return () => {
            this.globalSubscribers.delete(subscriber);
        };
    }

    emit(event: GatewayEvent): void {
        for (const subscriber of [...this.globalSubscribers]) {
            if (subscriber.excludeRunLogs && event.type === 'run:log') continue;
            if (subscriber.types && !subscriber.types.has(event.type)) continue;
            try {
                subscriber.listener(event);
            } catch {
            }
        }
    }

    emitTaskChanged(payload: Omit<TaskChangedEvent, 'type' | 'ts'>): TaskChangedEvent {
        const event: TaskChangedEvent = {
            type: 'task:changed',
            ts: Date.now(),
            ...payload,
        };
        this.emit(event);
        return event;
    }

    emitTemplateChanged(payload: Omit<TemplateChangedEvent, 'type' | 'ts'>): TemplateChangedEvent {
        const event: TemplateChangedEvent = {
            type: 'template:changed',
            ts: Date.now(),
            ...payload,
        };
        this.emit(event);
        return event;
    }

    emitRunStarted(payload: Omit<RunStartedEvent, 'type' | 'ts'>): RunStartedEvent {
        const existing = this.runBuffers.get(payload.runId);
        if (existing?.cleanupTimer) {
            clearTimeout(existing.cleanupTimer);
        }
        this.runBuffers.set(payload.runId, {
            taskId: payload.taskId,
            entries: [],
            head: 0,
            totalBytes: 0,
            nextSeq: 1,
            finished: false,
            cleanupTimer: null,
        });
        const event: RunStartedEvent = {
            type: 'run:started',
            ts: Date.now(),
            ...payload,
        };
        this.emit(event);
        return event;
    }

    emitRunLog(
        runId: number,
        taskId: number,
        stream: RunLogStream,
        line: string,
    ): RunLogEvent {
        let buffer = this.runBuffers.get(runId);
        if (!buffer) {
            buffer = {
                taskId,
                entries: [],
                head: 0,
                totalBytes: 0,
                nextSeq: 1,
                finished: false,
                cleanupTimer: null,
            };
            this.runBuffers.set(runId, buffer);
        }

        const event: RunLogEvent = {
            type: 'run:log',
            ts: Date.now(),
            runId,
            taskId,
            stream,
            line,
            seq: buffer.nextSeq++,
        };
        this.appendToBuffer(buffer, event);

        const subscribers = this.runSubscribers.get(runId);
        if (subscribers) {
            for (const listener of [...subscribers]) {
                try {
                    listener(event);
                } catch {
                }
            }
        }
        this.emit(event);
        return event;
    }

    emitRunFinished(payload: Omit<RunFinishedEvent, 'type' | 'ts'>): RunFinishedEvent {
        const event: RunFinishedEvent = {
            type: 'run:finished',
            ts: Date.now(),
            ...payload,
        };
        const buffer = this.runBuffers.get(payload.runId);
        if (buffer) {
            buffer.finished = true;
            if (buffer.cleanupTimer) clearTimeout(buffer.cleanupTimer);
            if (this.finishedBufferTtlMs <= 0) {
                this.runBuffers.delete(payload.runId);
            } else {
                buffer.cleanupTimer = setTimeout(() => {
                    if (this.runBuffers.get(payload.runId) === buffer) {
                        this.runBuffers.delete(payload.runId);
                    }
                }, this.finishedBufferTtlMs);
                buffer.cleanupTimer.unref?.();
            }
        }

        const subscribers = this.runSubscribers.get(payload.runId);
        if (subscribers) {
            for (const listener of [...subscribers]) {
                try {
                    listener(event);
                } catch {
                }
            }
        }
        this.emit(event);
        return event;
    }

    emitHealthChanged(payload: Omit<HealthChangedEvent, 'type' | 'ts'>): HealthChangedEvent {
        const event: HealthChangedEvent = {
            type: 'health:changed',
            ts: Date.now(),
            ...payload,
        };
        this.emit(event);
        return event;
    }

    getRunLogSnapshot(runId: number): RunLogSnapshot | null {
        const buffer = this.runBuffers.get(runId);
        if (!buffer) return null;
        return {
            active: !buffer.finished,
            finished: buffer.finished,
            lines: buffer.entries.slice(buffer.head).map((entry) => entry.event),
        };
    }

    subscribeRunLog(
        runId: number,
        listener: RunSubscriber,
    ): RunLogSubscription {
        let subscribers = this.runSubscribers.get(runId);
        if (!subscribers) {
            subscribers = new Set();
            this.runSubscribers.set(runId, subscribers);
        }
        subscribers.add(listener);

        const buffer = this.runBuffers.get(runId);
        const snapshot = buffer
            ? buffer.entries.slice(buffer.head).map((entry) => entry.event)
            : [];

        return {
            snapshot,
            active: buffer != null && !buffer.finished,
            finished: buffer?.finished ?? false,
            unsubscribe: () => {
                const current = this.runSubscribers.get(runId);
                if (!current) return;
                current.delete(listener);
                if (current.size === 0) this.runSubscribers.delete(runId);
            },
        };
    }

    registerWakeHandler(handler: WakeHandler): () => void {
        this.wakeHandlers.add(handler);
        return () => {
            this.wakeHandlers.delete(handler);
        };
    }

    requestWake(reason?: string): void {
        for (const handler of [...this.wakeHandlers]) {
            try {
                handler(reason);
            } catch {
            }
        }
    }

    reset(): void {
        for (const buffer of this.runBuffers.values()) {
            if (buffer.cleanupTimer) clearTimeout(buffer.cleanupTimer);
        }
        this.runBuffers.clear();
        this.runSubscribers.clear();
        this.globalSubscribers.clear();
        this.wakeHandlers.clear();
    }

    private appendToBuffer(buffer: RunLogBuffer, event: RunLogEvent): void {
        const bytes = Buffer.byteLength(event.line, 'utf8') + 1;
        if (bytes >= this.maxBufferBytes) {
            const truncatedLine = Buffer.from(event.line, 'utf8')
                .subarray(Math.max(0, bytes - this.maxBufferBytes))
                .toString('utf8');
            const trimmedEvent: RunLogEvent = { ...event, line: truncatedLine };
            buffer.entries = [{ event: trimmedEvent, bytes: Buffer.byteLength(truncatedLine, 'utf8') + 1 }];
            buffer.head = 0;
            buffer.totalBytes = buffer.entries[0].bytes;
            return;
        }

        buffer.entries.push({ event, bytes });
        buffer.totalBytes += bytes;

        while (
            (buffer.entries.length - buffer.head > this.maxBufferLines
                || buffer.totalBytes > this.maxBufferBytes)
            && buffer.head < buffer.entries.length - 1
        ) {
            buffer.totalBytes -= buffer.entries[buffer.head].bytes;
            buffer.entries[buffer.head] = undefined as unknown as BufferedLogEntry;
            buffer.head += 1;
        }

        if (buffer.head >= 512 && buffer.head * 2 >= buffer.entries.length) {
            buffer.entries = buffer.entries.slice(buffer.head);
            buffer.head = 0;
        }
    }
}

export const gatewayEvents = new GatewayEventBus();
