import type { Task } from '@core/db/schema';
import type { TaskMetadata } from '@core/metadata';

export interface RunnerExecutionContext {
    task: Task;
    runId: number;
    cwd: string;
    agent: string;
    model: string | null;
    variant: string | null;
    prompt: string;
    title: string;
    metadata: TaskMetadata | null;
    signal: AbortSignal;
    onSessionId: (sessionId: string) => void;
    onOutputChunk: (chunk: string) => void;
}

export interface RunnerExecutionResult {
    ok: boolean;
    sessionId: string | null;
    errorMessage?: string;
    remoteInterruptFailed?: boolean;
}

/**
 * 通用 AI Agent 执行器契约。
 * 屏蔽不同 Agent 运行时（OpenCode CLI / OpenCode Server / Claude Code / Codex）的调用差异，
 * 让调度内核（队列、cron、重试、超时、Webhook）与具体运行时彻底解耦。
 */
export interface AgentRunner {
    readonly name: string;
    execute(ctx: RunnerExecutionContext): Promise<RunnerExecutionResult>;
}
