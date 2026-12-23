import type { AgentRunner, RunnerExecutionContext, RunnerExecutionResult } from './types';

export interface OpenCodeServerRunnerOptions {
    baseUrl?: string;
    password?: string;
    defaultModel?: string;
    allowInsecureHttp?: boolean;
    /** 存在异步子代理时，根会话与全部子会话均空闲后的静默收口宽限（毫秒），避免漏掉即将送达的收件箱回调 */
    childSettleGraceMs?: number;
    fetchImpl?: typeof fetch;
}

const DEFAULT_CHILD_SETTLE_GRACE_MS = 1_500;

interface AgentCatalogItem {
    id?: string;
    hidden?: boolean;
    disabled?: boolean;
    mode?: string;
    model?: { providerID?: string; id?: string; variant?: string } | null;
}

interface ParsedModelSpec {
    providerID: string;
    id: string;
    variant?: string;
}

const MAX_SSE_BUFFER_CHARS = 2 * 1024 * 1024;

function isLoopbackHost(hostname: string): boolean {
    const h = hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function sanitizeErrorDetail(raw: string, maxLen = 240): string {
    if (!raw) return '';
    return raw
        .replace(/(authorization\s*[:=]\s*)(basic|bearer)\s+[^\s,;'"`]+/gi, '$1$2 [REDACTED]')
        .replace(/(basic|bearer)\s+[A-Za-z0-9+/_=-]{12,}/gi, '$1 [REDACTED]')
        .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;{}]+/gi, '$1[REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-[REDACTED]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

function parseModelSpec(rawModel: string | null, explicitVariant: string | null): ParsedModelSpec | null {
    if (!rawModel || rawModel === 'default') return null;
    let modelStr = rawModel.trim();
    let variant = explicitVariant?.trim() || undefined;
    const hashIdx = modelStr.indexOf('#');
    if (hashIdx > 0) {
        const embedded = modelStr.slice(hashIdx + 1).trim();
        modelStr = modelStr.slice(0, hashIdx).trim();
        if (!variant && embedded) variant = embedded;
    }
    const slashIdx = modelStr.indexOf('/');
    if (slashIdx <= 0 || slashIdx === modelStr.length - 1) return null;
    return {
        providerID: modelStr.slice(0, slashIdx),
        id: modelStr.slice(slashIdx + 1),
        ...(variant ? { variant } : {}),
    };
}

/**
 * 直连常驻 OpenCode 2.x HTTP Server 的执行器（Runner）。
 * 协议严格对齐 OpenCode 2.x（已验证兼容 v2.0.32 与 v2.4.x）：
 *   1) GET  /api/agent?location[directory]=<cwd>   校验 Agent 可用并解析首选模型
 *   2) POST /api/session                           创建会话并写入 metadata
 *   3) PATCH /api/session/:id                      设置任务名称为会话标题
 *   4) POST /api/session/:id/model                 按 任务 → Agent → 默认模型 切换模型
 *   5) GET  /api/event                             先订阅全局 SSE 事件流并校验 text/event-stream
 *   6) POST /api/session/:id/prompt                提交提示词
 *   7) 监听根会话及派生子会话的 session.text.delta / session.step.ended / permission.asked /
 *      form.created / session.execution.{succeeded,failed,interrupted}，非交互交互请求立即中止
 *   8) 取消、超时或流异常中断时同步等待 POST /api/session/:id/interrupt（有界超时）
 */
export function resolveOpenCodeServerPassword(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
    return (explicit ?? env.OPENCODE_PASSWORD ?? env.OPENCODE_SERVER_PASSWORD ?? '').trim();
}

export type RemoteInterruptOutcome = 'interrupted' | 'not-found' | 'skipped' | 'failed';

export async function interruptOpenCodeServerSession(
    sessionId: string,
    options: {
        baseUrl?: string;
        password?: string;
        allowInsecureHttp?: boolean;
        fetchImpl?: typeof fetch;
    } = {},
): Promise<RemoteInterruptOutcome> {
    const baseUrl = (options.baseUrl ?? process.env.OPENCODE_URL ?? '').trim().replace(/\/+$/, '');
    const password = resolveOpenCodeServerPassword(options.password);
    const allowInsecureHttp = options.allowInsecureHttp ?? (process.env.SUPERTASK_ALLOW_INSECURE_HTTP === '1');
    if (!baseUrl || !password) return 'skipped';
    let parsed: URL;
    try {
        parsed = new URL(baseUrl);
    } catch {
        return 'failed';
    }
    if (parsed.protocol !== 'https:'
        && !(parsed.protocol === 'http:' && (isLoopbackHost(parsed.hostname) || allowInsecureHttp))) {
        return 'failed';
    }
    const fetchFn = options.fetchImpl ?? fetch;
    try {
        const resp = await fetchFn(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}/interrupt`, {
            method: 'POST',
            headers: {
                authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
            },
            signal: AbortSignal.timeout(3_000),
        });
        if (resp.ok) return 'interrupted';
        if (resp.status === 404) return 'not-found';
        console.warn(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'warn',
            msg: 'opencode-server session interrupt returned non-2xx',
            sessionId,
            status: resp.status,
        }));
        return 'failed';
    } catch (error) {
        console.warn(JSON.stringify({
            ts: new Date().toISOString(),
            level: 'warn',
            msg: 'opencode-server session interrupt failed',
            sessionId,
            error: sanitizeErrorDetail(error instanceof Error ? error.message : String(error), 200),
        }));
        return 'failed';
    }
}

export class OpenCodeServerRunner implements AgentRunner {
    readonly name = 'opencode-server';
    private readonly baseUrl: string;
    private readonly password: string;
    private readonly defaultModel: string;
    private readonly allowInsecureHttp: boolean;
    private readonly childSettleGraceMs: number;
    private readonly fetchFn: typeof fetch;

    constructor(options: OpenCodeServerRunnerOptions = {}) {
        const rawUrl = (options.baseUrl ?? process.env.OPENCODE_URL ?? '').trim();
        this.baseUrl = rawUrl.replace(/\/+$/, '');
        this.password = resolveOpenCodeServerPassword(options.password);
        this.defaultModel = (options.defaultModel ?? process.env.SUPERTASK_DEFAULT_MODEL ?? process.env.DEFAULT_MODEL ?? '').trim();
        this.allowInsecureHttp = options.allowInsecureHttp ?? (process.env.SUPERTASK_ALLOW_INSECURE_HTTP === '1');
        this.childSettleGraceMs = typeof options.childSettleGraceMs === 'number' && options.childSettleGraceMs >= 0
            ? options.childSettleGraceMs
            : DEFAULT_CHILD_SETTLE_GRACE_MS;
        this.fetchFn = options.fetchImpl ?? fetch;
    }

    private authHeaders(extra: Record<string, string> = {}): Record<string, string> {
        const headers: Record<string, string> = { ...extra };
        if (this.password) {
            headers.authorization = `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
        }
        return headers;
    }

    private async interruptSession(sessionId: string): Promise<RemoteInterruptOutcome> {
        return interruptOpenCodeServerSession(sessionId, {
            baseUrl: this.baseUrl,
            password: this.password,
            allowInsecureHttp: this.allowInsecureHttp,
            fetchImpl: this.fetchFn,
        });
    }

    async execute(ctx: RunnerExecutionContext): Promise<RunnerExecutionResult> {
        if (!this.baseUrl) {
            return { ok: false, sessionId: null, errorMessage: 'opencode-server Runner 缺少 OPENCODE_URL 配置' };
        }
        if (!this.password) {
            return { ok: false, sessionId: null, errorMessage: 'opencode-server Runner 缺少 OPENCODE_PASSWORD 配置' };
        }

        let parsedBaseUrl: URL;
        try {
            parsedBaseUrl = new URL(this.baseUrl);
        } catch {
            return { ok: false, sessionId: null, errorMessage: 'OPENCODE_URL 不是有效的 HTTP(S) 地址' };
        }
        if (parsedBaseUrl.protocol !== 'https:'
            && !(parsedBaseUrl.protocol === 'http:' && (isLoopbackHost(parsedBaseUrl.hostname) || this.allowInsecureHttp))) {
            return {
                ok: false,
                sessionId: null,
                errorMessage: '安全限制：非本机地址禁止通过明文 HTTP 传输 OpenCode 口令（请使用 HTTPS 或设置 SUPERTASK_ALLOW_INSECURE_HTTP=1）',
            };
        }

        // 严格校验显式指定的模型格式，避免静默回退到其他模型
        const explicitModel = ctx.model && ctx.model !== 'default' ? ctx.model.trim() : null;
        const explicitVariant = ctx.variant && ctx.variant !== 'default' ? ctx.variant.trim() : null;
        if (explicitModel && !parseModelSpec(explicitModel, explicitVariant)) {
            return { ok: false, sessionId: null, errorMessage: `无效的模型格式（需要 provider/model）：${explicitModel}` };
        }

        let sessionId: string | null = null;
        let trackedSessionIds = new Set<string>();
        let interruptedRemote = false;
        let lastInterruptFailed = false;
        const ensureInterrupt = async (targetIds?: Iterable<string>): Promise<boolean> => {
            if (interruptedRemote && !targetIds) return !lastInterruptFailed;
            const ids = new Set<string>();
            if (targetIds) {
                for (const id of targetIds) if (id) ids.add(id);
            } else {
                for (const id of trackedSessionIds) if (id) ids.add(id);
            }
            if (sessionId) ids.add(sessionId);
            if (ids.size === 0) return true;
            interruptedRemote = true;
            const outcomes = await Promise.all([...ids].map((id) => this.interruptSession(id)));
            lastInterruptFailed = outcomes.some((outcome) => outcome === 'failed');
            return !lastInterruptFailed;
        };

        const sseController = new AbortController();
        let settleTimer: ReturnType<typeof setTimeout> | null = null;
        let settledResult: RunnerExecutionResult | null = null;
        const clearSettleTimer = () => {
            if (settleTimer) {
                clearTimeout(settleTimer);
                settleTimer = null;
            }
        };
        const onOuterAbort = () => {
            clearSettleTimer();
            sseController.abort();
        };
        if (ctx.signal.aborted) {
            return { ok: false, sessionId: null, errorMessage: '任务已取消' };
        }
        ctx.signal.addEventListener('abort', onOuterAbort, { once: true });

        try {
            // 1. 校验目标目录中的 Agent 定义并提取 Agent 自带模型
            const agentUrl = new URL(`${this.baseUrl}/api/agent`);
            agentUrl.searchParams.set('location[directory]', ctx.cwd);
            let agentDef: AgentCatalogItem | undefined;
            for (let attempt = 0; attempt < 4; attempt += 1) {
                const agentResp = await this.fetchFn(agentUrl.toString(), {
                    headers: this.authHeaders(),
                    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
                });
                if (!agentResp.ok) {
                    return { ok: false, sessionId: null, errorMessage: `无法读取 OpenCode Agent 清单：HTTP ${agentResp.status}` };
                }
                const payload = await agentResp.json() as { data?: AgentCatalogItem[] };
                agentDef = Array.isArray(payload.data) ? payload.data.find((a) => a.id === ctx.agent) : undefined;
                if (agentDef) break;
                if (attempt < 3) await new Promise((r) => setTimeout(r, 250));
            }
            if (!agentDef || agentDef.hidden || agentDef.disabled || agentDef.mode === 'subagent') {
                return { ok: false, sessionId: null, errorMessage: `任务的 Agent 已不存在或不可用（${ctx.agent}）` };
            }

            // 2. 创建会话（绑定 cwd 与 metadata）
            const createResp = await this.fetchFn(`${this.baseUrl}/api/session`, {
                method: 'POST',
                headers: this.authHeaders({ 'content-type': 'application/json' }),
                body: JSON.stringify({
                    agent: ctx.agent,
                    location: { directory: ctx.cwd },
                    metadata: {
                        ...(ctx.metadata ?? {}),
                        supertaskTaskId: ctx.task.id,
                        supertaskRunId: ctx.runId,
                    },
                }),
                signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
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

            // 3. 设置会话标题（best-effort）
            const cleanTitle = ctx.title.replace(/\s+/g, ' ').trim().slice(0, 200);
            if (cleanTitle) {
                await this.fetchFn(`${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}`, {
                    method: 'PATCH',
                    headers: this.authHeaders({ 'content-type': 'application/json' }),
                    body: JSON.stringify({ title: cleanTitle }),
                    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5_000)]),
                }).catch(() => undefined);
            }

            // 4. 切换模型（任务显式指定 → Agent 首选 → SUPERTASK_DEFAULT_MODEL），保留显式 variant
            let modelSpec = explicitModel ? parseModelSpec(explicitModel, explicitVariant) : null;
            if (!modelSpec && agentDef.model?.providerID && agentDef.model?.id) {
                const resolvedVariant = explicitVariant
                    ?? (agentDef.model.variant && agentDef.model.variant !== 'default' ? agentDef.model.variant : undefined);
                modelSpec = {
                    providerID: agentDef.model.providerID,
                    id: agentDef.model.id,
                    ...(resolvedVariant ? { variant: resolvedVariant } : {}),
                };
            }
            if (!modelSpec && this.defaultModel) {
                modelSpec = parseModelSpec(this.defaultModel, explicitVariant);
            }
            if (explicitVariant && !modelSpec) {
                return { ok: false, sessionId, errorMessage: '指定了 variant 但未配置可用模型' };
            }
            if (modelSpec) {
                const switchResp = await this.fetchFn(
                    `${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/model`,
                    {
                        method: 'POST',
                        headers: this.authHeaders({ 'content-type': 'application/json' }),
                        body: JSON.stringify({ model: modelSpec }),
                        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]),
                    },
                );
                if (!switchResp.ok) {
                    return { ok: false, sessionId, errorMessage: `切换 OpenCode 模型失败：HTTP ${switchResp.status}` };
                }
            }

            // 5. 先订阅全局 SSE 事件流并校验 content-type，再发 prompt，避免快响应丢失事件
            const sseResp = await this.fetchFn(`${this.baseUrl}/api/event`, {
                headers: this.authHeaders({ accept: 'text/event-stream' }),
                signal: sseController.signal,
            });
            const contentType = sseResp.headers.get('content-type') || '';
            if (!sseResp.ok || !sseResp.body || !contentType.toLowerCase().includes('text/event-stream')) {
                sseController.abort();
                return {
                    ok: false,
                    sessionId,
                    errorMessage: `无法订阅 OpenCode 事件流：HTTP ${sseResp.status}${contentType ? ` (${contentType})` : ''}`,
                };
            }

            // 6. 提交 prompt
            const promptResp = await this.fetchFn(
                `${this.baseUrl}/api/session/${encodeURIComponent(sessionId)}/prompt`,
                {
                    method: 'POST',
                    headers: this.authHeaders({ 'content-type': 'application/json' }),
                    body: JSON.stringify({ text: ctx.prompt }),
                    signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(15_000)]),
                },
            );
            if (!promptResp.ok) {
                sseController.abort();
                const detail = sanitizeErrorDetail(await promptResp.text().catch(() => ''));
                return {
                    ok: false,
                    sessionId,
                    errorMessage: `OpenCode 提交任务失败：HTTP ${promptResp.status}${detail ? ` ${detail}` : ''}`,
                };
            }

            // 7. 消费 SSE 事件直至本会话家族终态（同步追踪派生子/孙会话与异步收件箱，避免根会话先 idle 导致子代理未完即提前收口）
            trackedSessionIds = new Set<string>([sessionId]);
            const activeSessionIds = new Set<string>([sessionId]);
            const pendingInboxIds = new Set<string>();
            let hasChildSessions = false;
            let rootSucceeded = false;

            const scheduleFamilySettleIfIdle = () => {
                clearSettleTimer();
                if (!rootSucceeded || activeSessionIds.size > 0 || pendingInboxIds.size > 0) return;
                if (this.childSettleGraceMs === 0) {
                    settledResult = { ok: true, sessionId: sessionId! };
                    sseController.abort();
                    return;
                }
                settleTimer = setTimeout(() => {
                    settleTimer = null;
                    if (!ctx.signal.aborted && rootSucceeded && activeSessionIds.size === 0 && pendingInboxIds.size === 0) {
                        settledResult = { ok: true, sessionId: sessionId! };
                        sseController.abort();
                    }
                }, this.childSettleGraceMs);
            };

            const reader = sseResp.body.getReader();
            const decoder = new TextDecoder();
            let buffer = '';
            let pendingText = '';
            const flushText = () => {
                if (!pendingText) return;
                ctx.onOutputChunk(`${JSON.stringify({ type: 'text', sessionID: sessionId, part: { text: pendingText } })}\n`);
                pendingText = '';
            };

            const processEventPayload = async (rawData: string): Promise<RunnerExecutionResult | null> => {
                let evt: {
                    type?: string;
                    data?: {
                        id?: string;
                        parentID?: string;
                        sessionID?: string;
                        inboxID?: string;
                        delta?: string;
                        text?: string;
                        error?: { name?: string; message?: string; data?: { message?: string } };
                        form?: { sessionID?: string };
                        session?: { id?: string; sessionID?: string; parentID?: string };
                    };
                };
                try {
                    evt = JSON.parse(rawData);
                } catch {
                    return null;
                }
                const evtType = evt.type || '';

                // 追踪由根会话或子会话派生的新子会话（兼容 OpenCode 2.x 的 data.sessionID 及旧式 data.id / data.session.id）
                // 注意：不把刚创建但尚未收到 execution.started 的子会话永久标为 active（防空闲 fork 永不收口）；
                // 通过 hasChildSessions + childSettleGraceMs 静默宽限窗口平滑接住紧随其后的 child execution.started。
                if (evtType === 'session.created') {
                    const childId = evt.data?.sessionID ?? evt.data?.id ?? evt.data?.session?.sessionID ?? evt.data?.session?.id ?? '';
                    const parentId = evt.data?.parentID ?? evt.data?.session?.parentID ?? '';
                    if (childId && parentId && trackedSessionIds.has(parentId)) {
                        trackedSessionIds.add(childId);
                        hasChildSessions = true;
                        clearSettleTimer();
                        if (rootSucceeded) scheduleFamilySettleIfIdle();
                    }
                    return null;
                }

                if (evtType === 'session.deleted') {
                    const delId = evt.data?.sessionID ?? evt.data?.id ?? '';
                    if (delId && delId !== sessionId && trackedSessionIds.has(delId)) {
                        trackedSessionIds.delete(delId);
                        activeSessionIds.delete(delId);
                        scheduleFamilySettleIfIdle();
                    }
                    return null;
                }

                const evtSessionId = evt.data?.sessionID ?? evt.data?.form?.sessionID ?? '';
                if (!evtSessionId || !trackedSessionIds.has(evtSessionId)) return null;

                // 非交互权限/提问请求：无论是根会话还是子代理触发，一律立即中止全部追踪会话
                if (evtType === 'permission.asked' || evtType === 'form.created') {
                    clearSettleTimer();
                    flushText();
                    const message = evtType === 'permission.asked'
                        ? '任务需要人工批准，后台执行已停止。请在交互对话中处理，或明确调整该Agent的操作权限后重试。'
                        : '任务需要你回答问题，后台执行已停止。请补全任务说明后重试，或在交互对话中处理。';
                    ctx.onOutputChunk(`${JSON.stringify({
                        type: 'error',
                        sessionID: sessionId,
                        error: { name: 'InteractionRequired', data: { message } },
                    })}\n`);
                    await ensureInterrupt(trackedSessionIds);
                    return { ok: false, sessionId, errorMessage: message };
                }

                // 追踪会话家族内的异步收件箱消息（如子代理完成回投 <background-result> 唤醒根会话）
                if (evtType === 'session.inbox.enqueued') {
                    if (evt.data?.inboxID) {
                        pendingInboxIds.add(evt.data.inboxID);
                    }
                    clearSettleTimer();
                    if (!evt.data?.inboxID && rootSucceeded) scheduleFamilySettleIfIdle();
                    return null;
                }

                if (evtType === 'session.inbox.delivered' || evtType === 'session.inbox.cancelled') {
                    if (evt.data?.inboxID) pendingInboxIds.delete(evt.data.inboxID);
                    scheduleFamilySettleIfIdle();
                    return null;
                }

                if (evtType === 'session.execution.started') {
                    activeSessionIds.add(evtSessionId);
                    clearSettleTimer();
                    if (evtSessionId === sessionId) {
                        rootSucceeded = false;
                    }
                    return null;
                }

                // 子会话终态：移出活跃集合；若整棵家族均已空闲则开启静默收口窗口（等待可能的收件箱唤醒根会话）
                if (evtSessionId !== sessionId) {
                    if (
                        evtType === 'session.execution.succeeded'
                        || evtType === 'session.execution.failed'
                        || evtType === 'session.execution.interrupted'
                    ) {
                        activeSessionIds.delete(evtSessionId);
                        scheduleFamilySettleIfIdle();
                    }
                    return null;
                }

                if (evtType === 'session.text.delta') {
                    const delta = typeof evt.data?.delta === 'string'
                        ? evt.data.delta
                        : typeof evt.data?.text === 'string'
                            ? evt.data.text
                            : '';
                    if (delta) {
                        pendingText += delta;
                        if (pendingText.includes('\n') || pendingText.length >= 256) flushText();
                    }
                    return null;
                }

                if (evtType === 'session.step.ended') {
                    flushText();
                    return null;
                }

                if (evtType === 'session.execution.succeeded') {
                    flushText();
                    activeSessionIds.delete(sessionId!);
                    rootSucceeded = true;
                    // 未派生子代理且无待投递收件箱时立即返回（0 额外延迟）
                    if (!hasChildSessions && activeSessionIds.size === 0 && pendingInboxIds.size === 0) {
                        clearSettleTimer();
                        return { ok: true, sessionId };
                    }
                    // 存在子代理或待投递收件箱时继续监听，待整棵会话家族空闲并渡过静默窗口再收口
                    scheduleFamilySettleIfIdle();
                    return null;
                }

                if (evtType === 'session.execution.failed') {
                    clearSettleTimer();
                    flushText();
                    activeSessionIds.delete(sessionId!);
                    const rawErr = evt.data?.error?.data?.message || evt.data?.error?.message || '任务执行失败';
                    const errMsg = sanitizeErrorDetail(rawErr, 400) || '任务执行失败';
                    ctx.onOutputChunk(`${JSON.stringify({
                        type: 'error',
                        sessionID: sessionId,
                        error: { name: evt.data?.error?.name || 'ExecutionError', data: { message: errMsg } },
                    })}\n`);
                    if (activeSessionIds.size > 0) {
                        await ensureInterrupt(trackedSessionIds);
                    }
                    return { ok: false, sessionId, errorMessage: errMsg };
                }

                if (evtType === 'session.execution.interrupted') {
                    clearSettleTimer();
                    flushText();
                    activeSessionIds.delete(sessionId!);
                    if (activeSessionIds.size > 0) {
                        await ensureInterrupt(trackedSessionIds);
                    }
                    return { ok: false, sessionId, errorMessage: '任务执行已中断' };
                }

                return null;
            };

            let pendingCr = false;
            const drainFrames = async (): Promise<RunnerExecutionResult | null> => {
                let sepIdx = buffer.indexOf('\n\n');
                while (sepIdx >= 0) {
                    const frame = buffer.slice(0, sepIdx);
                    buffer = buffer.slice(sepIdx + 2);
                    const dataLines: string[] = [];
                    for (const line of frame.split('\n')) {
                        if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
                    }
                    if (dataLines.length > 0) {
                        const terminal = await processEventPayload(dataLines.join('\n'));
                        if (terminal) {
                            sseController.abort();
                            return terminal;
                        }
                    }
                    sepIdx = buffer.indexOf('\n\n');
                }
                return null;
            };
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) {
                        if (pendingCr) {
                            buffer += '\n';
                            pendingCr = false;
                        }
                        const tailTerminal = await drainFrames();
                        if (tailTerminal) return tailTerminal;
                        break;
                    }
                    let chunk = decoder.decode(value, { stream: true });
                    if (pendingCr) {
                        chunk = `\r${chunk}`;
                        pendingCr = false;
                    }
                    if (chunk.endsWith('\r')) {
                        pendingCr = true;
                        chunk = chunk.slice(0, -1);
                    }
                    buffer += chunk.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                    if (buffer.length > MAX_SSE_BUFFER_CHARS) {
                        buffer = buffer.slice(-MAX_SSE_BUFFER_CHARS);
                    }
                    const terminal = await drainFrames();
                    if (terminal) return terminal;
                }
            } finally {
                clearSettleTimer();
                reader.releaseLock();
            }

            flushText();
            if (settledResult) {
                return settledResult;
            }
            if (rootSucceeded && activeSessionIds.size === 0 && pendingInboxIds.size === 0 && !ctx.signal.aborted) {
                return { ok: true, sessionId };
            }
            if (ctx.signal.aborted) {
                const confirmed = await ensureInterrupt(trackedSessionIds);
                return {
                    ok: false,
                    sessionId,
                    errorMessage: '任务已取消',
                    ...(!confirmed ? { remoteInterruptFailed: true } : {}),
                };
            }
            // 流提前断开且未收到终态：主动中止远端会话，避免后续重试产生双写副作用
            const confirmed = await ensureInterrupt(trackedSessionIds);
            return {
                ok: false,
                sessionId,
                errorMessage: 'OpenCode 事件流提前断开，已中止远端会话',
                ...(!confirmed ? { remoteInterruptFailed: true } : {}),
            };
        } catch (error) {
            clearSettleTimer();
            if (settledResult) {
                return settledResult;
            }
            if (ctx.signal.aborted) {
                const confirmed = await ensureInterrupt(trackedSessionIds);
                return {
                    ok: false,
                    sessionId,
                    errorMessage: '任务已取消',
                    ...(!confirmed ? { remoteInterruptFailed: true } : {}),
                };
            }
            const confirmed = sessionId ? await ensureInterrupt(trackedSessionIds) : true;
            const msg = sanitizeErrorDetail(error instanceof Error ? error.message : String(error), 300) || 'Runner 执行异常';
            return {
                ok: false,
                sessionId,
                errorMessage: msg,
                ...(!confirmed ? { remoteInterruptFailed: true } : {}),
            };
        } finally {
            clearSettleTimer();
            sseController.abort();
            ctx.signal.removeEventListener('abort', onOuterAbort);
        }
    }
}
