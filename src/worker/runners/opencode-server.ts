import type { AgentRunner, RunnerExecutionContext, RunnerExecutionResult } from './types';

export interface OpenCodeServerRunnerOptions {
    baseUrl?: string;
    password?: string;
    fetchImpl?: typeof fetch;
}

/**
 * 直连常驻 OpenCode 2.x HTTP Server 的执行器（Runner）。
 * 相比 `--standalone` CLI，复用常驻运行时的 MCP 长连接与内存状态，
 * 并在检测到非交互权限/提问请求时立即安全中止会话。
 */
export class OpenCodeServerRunner implements AgentRunner {
    readonly name = 'opencode-server';
    private readonly baseUrl: string;
    private readonly password: string;
    private readonly fetchFn: typeof fetch;

    constructor(options: OpenCodeServerRunnerOptions = {}) {
        const rawUrl = (options.baseUrl ?? process.env.OPENCODE_URL ?? '').trim();
        this.baseUrl = rawUrl.replace(/\/+$/, '');
        this.password = (options.password ?? process.env.OPENCODE_PASSWORD ?? '').trim();
        this.fetchFn = options.fetchImpl ?? fetch;
    }

    private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
        const headers: Record<string, string> = { ...extra };
        if (this.password) {
            headers.authorization = `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
        }
        return headers;
    }

    async execute(ctx: RunnerExecutionContext): Promise<RunnerExecutionResult> {
        if (!this.baseUrl) {
            return { ok: false, sessionId: null, errorMessage: 'opencode-server Runner 缺少 OPENCODE_URL 配置' };
        }
        if (!this.password) {
            return { ok: false, sessionId: null, errorMessage: 'opencode-server Runner 缺少 OPENCODE_PASSWORD 配置' };
        }

        let sessionId: string | null = null;
        try {
            const createResp = await this.fetchFn(`${this.baseUrl}/api/session`, {
                method: 'POST',
                headers: this.authHeaders({ 'content-type': 'application/json' }),
                body: JSON.stringify({
                    title: ctx.title,
                    location: { directory: ctx.cwd },
                    metadata: {
                        ...(ctx.metadata ?? {}),
                        supertaskTaskId: ctx.task.id,
                        supertaskRunId: ctx.runId,
                    },
                }),
                signal: ctx.signal,
            });
            if (!createResp.ok) {
                return { ok: false, sessionId: null, errorMessage: `创建 OpenCode 会话失败：HTTP ${createResp.status}` };
            }
            const created = await createResp.json() as { data?: { id?: string }; id?: string };
            sessionId = created.data?.id ?? created.id ?? null;
            if (!sessionId) {
                return { ok: false, sessionId: null, errorMessage: 'OpenCode 未返回有效的会话 ID' };
            }
            ctx.onSessionId(sessionId);

            const abortSession = async () => {
                if (!sessionId) return;
                await this.fetchFn(`${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/abort`, {
                    method: 'POST',
                    headers: this.authHeaders(),
                    signal: AbortSignal.timeout(5_000),
                }).catch(() => undefined);
            };
            const onAbort = () => { void abortSession(); };
            ctx.signal.addEventListener('abort', onAbort, { once: true });

            try {
                const promptBody: Record<string, unknown> = {
                    agent: ctx.agent,
                    parts: [{ type: 'text', text: ctx.prompt }],
                };
                if (ctx.model && ctx.model !== 'default') {
                    const slashIdx = ctx.model.indexOf('/');
                    if (slashIdx > 0) {
                        promptBody.model = {
                            providerID: ctx.model.slice(0, slashIdx),
                            modelID: ctx.model.slice(slashIdx + 1),
                            ...(ctx.variant ? { variant: ctx.variant } : {}),
                        };
                    }
                }

                const promptResp = await this.fetchFn(
                    `${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/message`,
                    {
                        method: 'POST',
                        headers: this.authHeaders({ 'content-type': 'application/json' }),
                        body: JSON.stringify(promptBody),
                        signal: ctx.signal,
                    },
                );
                if (!promptResp.ok) {
                    const detail = await promptResp.text().catch(() => '');
                    return {
                        ok: false,
                        sessionId,
                        errorMessage: `OpenCode 执行失败：HTTP ${promptResp.status}${detail ? ` ${detail.slice(0, 300)}` : ''}`,
                    };
                }

                const result = await promptResp.json() as {
                    data?: { parts?: Array<{ type?: string; text?: string }>; error?: { message?: string } };
                    parts?: Array<{ type?: string; text?: string }>;
                    error?: { message?: string };
                };
                const parts = result.data?.parts ?? result.parts ?? [];
                for (const part of parts) {
                    if (part.type === 'text' && typeof part.text === 'string') {
                        ctx.onOutputChunk(`${JSON.stringify({ type: 'text', sessionID: sessionId, part: { text: part.text } })}\n`);
                    }
                }
                const err = result.data?.error ?? result.error;
                if (err?.message) {
                    ctx.onOutputChunk(`${JSON.stringify({ type: 'error', sessionID: sessionId, error: { message: err.message } })}\n`);
                    return { ok: false, sessionId, errorMessage: err.message };
                }
                return { ok: true, sessionId };
            } finally {
                ctx.signal.removeEventListener('abort', onAbort);
            }
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return { ok: false, sessionId, errorMessage: msg };
        }
    }
}
