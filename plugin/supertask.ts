/**
 * OpenCode SuperTask 任务管理插件
 *
 * [输入]: 任务配置（名称、Agent、提示词等）
 * [输出]: 任务状态、执行结果
 * [定位]: 通过 supertask_* 工具管理 AI Agent 任务队列
 */

import { type Plugin, type ToolContext, tool } from "@opencode-ai/plugin";
import { TaskService, type EditableTaskUpdate, type TaskCloneOverrides } from "@core/services/task.service";
import { TaskRunService } from "@core/services/task-run.service";
import { TaskTemplateService } from "@core/services/task-template.service";
import { DB_FILE_PATH, getDb, sqlite } from "@core/db";
import { MANAGED_RUN_ENV, MANAGED_RUN_ENV_VALUE } from "@core/launch-protocol";
import { parseDuration } from "@core/duration";
import { compareSemanticVersions } from "@core/semver";
import { getPackageVersion } from "@core/package-version";
import { ensureGateway } from "../src/daemon/pm2";
import { executeUpgrade } from "../src/daemon/update";
import { wakeGateway } from "../src/cli/gateway-wake";

const DEFAULT_PROMPT_PREVIEW_CHARS = 240;
const DEFAULT_SUMMARY_CHARS = 240;
const DEFAULT_GET_LOG_TAIL_CHARS = 2_000;
const DEFAULT_LOGS_TAIL_LINES = 80;
const DEFAULT_LOGS_TAIL_CHARS = 8_000;

let _initialized = false;
let _writeBlockedReason: string | null = null;
let _upgradedTargetVersion: string | null = null;
let _executeUpgrade: typeof executeUpgrade = executeUpgrade;
let _ensureGateway: typeof ensureGateway = ensureGateway;

export function resetPluginInitStateForTest(): void {
    _initialized = false;
    _writeBlockedReason = null;
    _upgradedTargetVersion = null;
    _executeUpgrade = executeUpgrade;
    _ensureGateway = ensureGateway;
}

export function setPluginDepsForTest(deps: {
    executeUpgrade?: typeof executeUpgrade;
    ensureGateway?: typeof ensureGateway;
}): void {
    if (deps.executeUpgrade) _executeUpgrade = deps.executeUpgrade;
    if (deps.ensureGateway) _ensureGateway = deps.ensureGateway;
}

function readyGatewayVersion(): { fresh: boolean; version: string | null } {
    const lockRow = sqlite.prepare(
        "SELECT heartbeat_at, ready_at, version FROM gateway_lock WHERE id = 1",
    ).get() as { heartbeat_at: number; ready_at: number | null; version: string | null } | undefined;
    return {
        fresh: lockRow?.ready_at != null && Date.now() - lockRow.heartbeat_at < 30_000,
        version: lockRow?.version ?? null,
    };
}

export function shouldAttemptGatewayReplacement(
    pluginVersion: string,
    gatewayVersion: string | null,
): boolean {
    if (gatewayVersion === null) return true;
    const direction = compareSemanticVersions(pluginVersion, gatewayVersion);
    return direction !== null && direction >= 0;
}

function ensureInit() {
    const expectedVersion = getPackageVersion();
    if (_upgradedTargetVersion !== null) {
        _initialized = false;
        _writeBlockedReason = `SuperTask 已升级到 ${_upgradedTargetVersion}，当前会话仍运行旧版插件 ${expectedVersion}；请重启 OpenCode 后再写入队列`;
        return;
    }

    if (_initialized && _writeBlockedReason === null) {
        try {
            const currentReady = readyGatewayVersion();
            if (
                (currentReady.fresh && currentReady.version !== expectedVersion)
                || (
                    currentReady.version !== null
                    && currentReady.version !== expectedVersion
                    && !shouldAttemptGatewayReplacement(expectedVersion, currentReady.version)
                )
            ) {
                _initialized = false;
                _writeBlockedReason = `Gateway 版本 ${currentReady.version ?? "unknown"} 与当前插件 ${expectedVersion} 不一致；请重启 OpenCode 或显式执行 supertask upgrade`;
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            _initialized = false;
            _writeBlockedReason = `Gateway 版本校验失败: ${message}`;
            console.error("[supertask] Gateway version check failed:", message);
        }
        return;
    }

    try {
        getDb();
    } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        _writeBlockedReason = `DB init failed: ${message}`;
        console.error("[supertask] DB init failed:", message);
        return;
    }

    let initialReady = { fresh: false, version: null as string | null };
    try {
        initialReady = readyGatewayVersion();
        if (initialReady.fresh && initialReady.version === expectedVersion) {
            _writeBlockedReason = null;
            _initialized = true;
            return;
        }
        // 锁中记录的是最近一次就绪的 Gateway 版本。即使它此刻不新鲜（崩溃重启或恢复窗口），
        // 旧插件也不得自动替换更新版本的 Gateway；显式 supertask install/upgrade 才能切换版本。
        // 不永久锁死 _initialized，以便 Gateway 恢复到匹配版本后自愈。
        if (initialReady.version !== null && !shouldAttemptGatewayReplacement(expectedVersion, initialReady.version)) {
            _writeBlockedReason = `Gateway 版本 ${initialReady.version} 与当前插件 ${expectedVersion} 不一致；请重启 OpenCode 或显式执行 supertask upgrade`;
            return;
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        _writeBlockedReason = `Gateway 版本校验失败: ${message}`;
        console.error("[supertask] Gateway version check failed:", message);
        return;
    }

    if (process.env[MANAGED_RUN_ENV] === MANAGED_RUN_ENV_VALUE) {
        // Worker 托管的 OpenCode 子进程严禁触发 PM2 Gateway 替换，否则会杀掉正在承载自身的宿主 Gateway。
        if (initialReady.fresh) {
            _writeBlockedReason = `受管任务上下文检测到宿主 Gateway 版本 ${initialReady.version ?? "unknown"} 与当前插件 ${expectedVersion} 不一致，已阻止自动替换 Gateway`;
        } else {
            _writeBlockedReason = null;
            _initialized = true;
        }
        return;
    }

    try {
        const gateway = _ensureGateway();
        if (!gateway.ok) {
            if (initialReady.fresh) {
                _writeBlockedReason = `Gateway 版本 ${initialReady.version ?? "unknown"} 与插件 ${expectedVersion} 不一致，且未安装 pm2 无法安全替换`;
            } else {
                _writeBlockedReason = null;
                _initialized = true;
                console.warn("[supertask] Gateway 未自动启动：未安装 pm2。运行 `supertask install` 启用常驻执行，或运行 `supertask gateway` 前台启动。");
            }
        } else {
            const current = readyGatewayVersion();
            if (current.fresh && current.version === expectedVersion) {
                _writeBlockedReason = null;
                _initialized = true;
            } else {
                _writeBlockedReason = `Gateway 就绪版本 ${current.version ?? "unknown"} 与插件 ${expectedVersion} 不一致`;
            }
        }
    } catch (error) {
        // 瞬态异常（例如管理锁竞争或 Gateway 正在重启）不置 _initialized = true，
        // 后续写调用将重新探测 readyGatewayVersion() 并自愈。
        _writeBlockedReason = error instanceof Error ? error.message : String(error);
        console.error("[supertask] Gateway init failed:", _writeBlockedReason);
    }
}

function assertRuntimeWritable(): void {
    ensureInit();
    if (_writeBlockedReason) {
        throw new Error(`[supertask] 已阻止队列写入: ${_writeBlockedReason}`);
    }
}

function truncateText(value: string, maxChars: number): string {
    const normalized = value.replace(/\s+/g, " ").trim();
    if (normalized.length <= maxChars) return normalized;
    return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

function truncateTail(value: string | null | undefined, maxChars: number): { text: string | null; truncated: boolean } {
    if (!value) return { text: null, truncated: false };
    if (value.length <= maxChars) return { text: value, truncated: false };
    return { text: value.slice(-maxChars), truncated: true };
}

function extractExitCode(status: string | null | undefined, log: string | null | undefined): number | null {
    if (status === "done") return 0;
    if (!log) return null;
    const match = /opencode 退出码 (\d+)/.exec(log);
    return match ? Number(match[1]) : null;
}

function extractResultSummary(
    log: string | null | undefined,
    options: { maxChars?: number; preferPlainError?: boolean } = {},
): string | null {
    const maxChars = options.maxChars ?? DEFAULT_SUMMARY_CHARS;
    if (!log?.trim()) return null;
    let lastError: string | null = null;
    let lastText: string | null = null;
    const plainLines: string[] = [];

    for (const rawLine of log.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith("{")) {
            try {
                const parsed = JSON.parse(line) as {
                    type?: unknown;
                    error?: unknown;
                    message?: unknown;
                    part?: {
                        type?: unknown;
                        text?: unknown;
                        error?: unknown;
                        state?: { status?: unknown; error?: unknown };
                    };
                };
                if (parsed.type === "supertask_command" || parsed.type === "step_start" || parsed.type === "step_finish") {
                    continue;
                }
                if (parsed.type === "text" && parsed.part?.type === "text" && typeof parsed.part.text === "string" && parsed.part.text.trim()) {
                    lastText = parsed.part.text;
                    continue;
                }
                const err = parsed.error
                    ?? parsed.part?.error
                    ?? (parsed.part?.state?.status === "error" ? parsed.part.state.error : undefined);
                if (typeof err === "string" && err.trim()) {
                    lastError = err;
                } else if (err && typeof err === "object" && "message" in err && typeof (err as { message?: unknown }).message === "string") {
                    lastError = (err as { message: string }).message;
                } else if (parsed.type === "error" && typeof parsed.message === "string" && parsed.message.trim()) {
                    lastError = parsed.message;
                }
                continue;
            } catch {
                // Skip truncated JSON fragment produced by preview slicing.
                continue;
            }
        }
        plainLines.push(line);
    }

    const lastPlain = plainLines.length > 0 ? plainLines[plainLines.length - 1] : null;
    const candidate = options.preferPlainError
        ? (lastError ?? lastPlain ?? lastText)
        : (lastError ?? lastText ?? lastPlain);
    return candidate ? truncateText(candidate, maxChars) : null;
}

function sliceTailLog(
    content: string,
    tailLines: number,
    tailChars: number,
): { log: string; totalLength: number; truncated: boolean } {
    const totalLength = content.length;
    if (!content) return { log: "", totalLength: 0, truncated: false };
    const lines = content.split("\n");
    let sliced = lines.length > tailLines ? lines.slice(-tailLines).join("\n") : content;
    let truncated = lines.length > tailLines;
    if (sliced.length > tailChars) {
        sliced = sliced.slice(-tailChars);
        truncated = true;
    }
    return { log: sliced, totalLength, truncated };
}

async function notifyGateway(reason: string): Promise<void> {
    await wakeGateway(reason, { dbPath: DB_FILE_PATH });
}

const SYSTEM_INSTRUCTION = `
## SuperTask 任务队列系统

当前环境已安装 SuperTask 任务队列插件（所有工具自动锁定当前 OpenCode 项目目录）。你可以通过以下工具管理任务：

### 核心工作流

1. **创建与复用**: 用 \`supertask_add\` 创建任务、\`supertask_clone\` 克隆既有任务再跑、\`supertask_schedule\` 创建定时模板
2. **查看与排障**: 用 \`supertask_status\` 查看统计、\`supertask_list\` 查看精简列表、\`supertask_get\` 查看详情与最新执行摘要、\`supertask_logs\` 按需读取执行尾部日志
3. **调整与恢复**: 用 \`supertask_edit\` 修改未完成任务、\`supertask_cancel\` 取消任务、\`supertask_retry\` 重试失败任务

### 何时使用

- 当用户说"帮我创建一个任务"、"把这个做成定时任务"时，使用 \`supertask_add\` 或 \`supertask_schedule\`
- 当用户问"任务进展如何"时，用 \`supertask_status\` 和 \`supertask_list\`；需要排查失败原因时用 \`supertask_get\` 和 \`supertask_logs\`
- 当用户说"重试失败的任务"、"取消/修改/克隆某个任务"时，分别使用 \`supertask_retry\`、\`supertask_cancel\`、\`supertask_edit\`、\`supertask_clone\`

### 批次、并发与依赖

- \`batchId\` 是全局串行执行键：即使任务属于不同项目目录，所有具有相同非空 \`batchId\` 的任务也不会同时执行，Gateway 重启后仍然成立
- 不同 \`batchId\` 或未设置 \`batchId\` 的任务可以并行，但仍受 Gateway 全局并发上限和任务依赖约束
- 把需要互斥执行的任务设置为同一 \`batchId\`；建议使用“项目:用途”等全局唯一名称，不要给彼此独立、希望并行的任务复用同一 \`batchId\`
- \`batchId\` 只保证不并发，不保证不同优先级任务按创建顺序运行；若任务 B 必须等待任务 A 完成，应把 B 的 \`dependsOn\` 设置为 A 的任务 ID
- 向已有批次追加任务前，可用 \`supertask_status\` 的 \`batchId\` 查看当前项目统计，并以返回值 \`globalBatch.activeRunning\` 判断该批次是否已被任一项目占用；\`blockedByOtherProject\` 表示占用来自其他项目

### 调度模板

用 \`supertask_schedule\` 可创建三种定时任务：
- \`cron\`: cron 表达式（如 "0 9 * * 1-5" = 工作日 9 点）
- \`recurring\`: 固定间隔循环（如每 6 小时）
- \`delayed\`: 一次性定时执行
- \`max_instances\` 只限制自动调度产生的活跃实例（排队、运行中、等待重试）；手动“立即运行一次”始终创建任务并加入队列
`;

type ToolShape = Parameters<typeof tool>[0]["args"];
type ToolArgs<Args extends ToolShape> = Parameters<Parameters<typeof tool<Args>>[0]["execute"]>[0];
/** 工具只依赖项目目录，使同一实现可同时挂到 OpenCode 1.x 与 2.x 的工具上下文。 */
type ToolScope = Pick<ToolContext, "directory">;

function defineTool<Args extends ToolShape>(definition: {
    description: string;
    args: Args;
    execute(args: ToolArgs<Args>, scope: ToolScope): Promise<string>;
}) {
    const input = tool.schema.object(definition.args);
    return {
        ...definition,
        /** OpenCode 2.x 只提供 JSON Schema 校验，这里用同一份 zod 定义再次解析以保留 trim/范围约束。 */
        async run(value: unknown, scope: ToolScope): Promise<string> {
            const parsed = input.safeParse(value ?? {});
            if (!parsed.success) return JSON.stringify({ error: tool.schema.prettifyError(parsed.error) });
            return definition.execute(parsed.data as ToolArgs<Args>, scope);
        },
        jsonSchema(): Record<string, unknown> {
            const { $schema: _schema, ...schema } = tool.schema.toJSONSchema(input, { io: "input" });
            return schema;
        },
    };
}

const TOOLS = {
    // 创建任务
    supertask_add: defineTool({
        description:
            "在当前 OpenCode 项目目录创建新任务到持久队列。跨项目的相同非空 batchId 任务全局严格串行，不同批次可在全局并发上限内并行；dependsOn 用于表达必须完成的先后关系。返回任务 ID。任务按 urgency、importance、createdAt、id 的顺序调度。",
        args: {
            name: tool.schema.string().trim().min(1).describe("任务名称（人类可读）"),
            agent: tool.schema.string().trim().min(1).describe("执行的 Agent 名称，如 build、localize-gen"),
            prompt: tool.schema.string().trim().min(1).describe("发送给 Agent 的完整提示词"),
            model: tool.schema.string().trim().min(1).optional().describe("使用的模型，如 openai/gpt-5"),
            variant: tool.schema.string().trim().min(1).max(128).optional().describe("模型 variant，如 low、high、xhigh；仅在模型支持时使用"),
            category: tool.schema.enum(["translate", "generate", "review", "test", "general"]).optional().describe("任务分类"),
            importance: tool.schema.number().int().min(1).max(5).optional().describe("重要程度 1-5（5 最重要）"),
            urgency: tool.schema.number().int().min(1).max(5).optional().describe("紧急程度 1-5（5 最紧急）"),
            batchId: tool.schema.string().trim().min(1).optional().describe("全局串行批次 ID：即使属于不同项目，所有相同非空 batchId 的任务也不会同时执行；独立任务请省略，不要传空字符串或复用同一值"),
            dependsOn: tool.schema.number().int().positive().optional().describe("依赖的任务 ID；需要严格先后顺序时设置，前置任务完成后才会执行"),
            max_retries: tool.schema.number().int().min(0).max(1000).optional().describe("首次执行之外允许的重试次数，默认 3"),
            retry_backoff_ms: tool.schema.number().int().min(0).max(86_400_000).optional().describe("重试退避基础间隔 ms，默认 30000"),
            timeout_ms: tool.schema.number().int().min(1000).max(604_800_000).optional().describe("任务硬超时 ms；未传则使用 Gateway 默认值"),
        },
        async execute(args, context) {
            try {
                assertRuntimeWritable();
                const task = await TaskService.add({
                    name: args.name,
                    agent: args.agent,
                    prompt: args.prompt,
                    model: args.model,
                    variant: args.variant,
                    category: args.category ?? "general",
                    importance: args.importance ?? 3,
                    urgency: args.urgency ?? 3,
                    batchId: args.batchId,
                    dependsOn: args.dependsOn,
                    cwd: context.directory,
                    maxRetries: args.max_retries,
                    retryBackoffMs: args.retry_backoff_ms,
                    timeoutMs: args.timeout_ms,
                });
                await notifyGateway("plugin:add");
                return JSON.stringify({ id: task.id, status: "created" });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 获取下一条任务
    supertask_next: defineTool({
        description:
            "获取当前项目目录的下一个可执行任务（自动锁定当前项目目录）。候选包括 pending 和退避到期且 retryCount <= maxRetries 的 failed 任务，按 urgency、importance、createdAt、id 排序，并跳过依赖未完成的任务。",
        args: {},
        async execute(_args, context) {
            try {
                const task = await TaskService.next({ cwd: context.directory });
                if (task) {
                    return JSON.stringify({
                        id: task.id,
                        name: task.name,
                        agent: task.agent,
                        model: task.model,
                        variant: task.variant,
                        prompt: task.prompt,
                        cwd: task.cwd,
                        category: task.category,
                        importance: task.importance,
                        urgency: task.urgency,
                    });
                } else {
                    return JSON.stringify({ id: null, message: "No executable tasks" });
                }
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 查看统计
    supertask_status: defineTool({
        description: "查看当前项目目录的任务队列统计（自动锁定当前项目目录）。传入 batchId 时还返回跨项目的 globalBatch 统计和是否被其他项目占用。",
        args: {
            batchId: tool.schema.string().trim().min(1).optional().describe("按批次筛选；同名批次在所有项目间全局串行"),
        },
        async execute(args, context) {
            try {
                const project = await TaskService.stats({
                    batchId: args.batchId,
                    cwd: context.directory,
                });
                if (args.batchId === undefined) return JSON.stringify(project);

                const [globalBatch, activeRunning, globalActiveRunning] = await Promise.all([
                    TaskService.stats({ batchId: args.batchId }),
                    TaskService.countRunning({ batchId: args.batchId, cwd: context.directory }),
                    TaskService.countRunning({ batchId: args.batchId }),
                ]);
                return JSON.stringify({
                    ...project,
                    activeRunning,
                    globalBatch: {
                        ...globalBatch,
                        activeRunning: globalActiveRunning,
                    },
                    blockedByOtherProject: globalActiveRunning > activeRunning,
                });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 重试失败任务
    supertask_retry: defineTool({
        description:
            "重试当前项目目录中失败或死信状态的任务（自动锁定当前项目目录）。将状态重置为 pending 并清零重试计数。",
        args: {
            id: tool.schema.number().int().positive().optional().describe("任务 ID"),
            batchId: tool.schema.string().trim().min(1).optional().describe("批次 ID（批量重试）"),
        },
        async execute(args, context) {
            try {
                assertRuntimeWritable();
                if (args.id !== undefined) {
                    const task = await TaskService.retry(args.id, { cwd: context.directory });
                    if (task) {
                        await notifyGateway("plugin:retry");
                        return JSON.stringify({ id: task.id, status: task.status });
                    } else {
                        return JSON.stringify({ error: "Task not found or not failed" });
                    }
                } else if (args.batchId !== undefined) {
                    const count = await TaskService.retryBatch(args.batchId, { cwd: context.directory });
                    if (count > 0) await notifyGateway("plugin:retry-batch");
                    return JSON.stringify({ retried: count, batchId: args.batchId });
                } else {
                    return JSON.stringify({ error: "Please specify id or batchId" });
                }
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 取消任务
    supertask_cancel: defineTool({
        description:
            "取消当前项目目录中处于 pending、running 或 failed 状态的任务（自动锁定当前项目目录）。运行中任务会由 Gateway 优雅终止其进程组，并递归收敛依赖它的下游任务。",
        args: {
            id: tool.schema.number().int().positive().describe("要取消的任务 ID"),
        },
        async execute(args, context) {
            try {
                assertRuntimeWritable();
                const task = await TaskService.cancel(args.id, { cwd: context.directory });
                if (!task) {
                    return JSON.stringify({ error: "Task not found or cannot be cancelled" });
                }
                await notifyGateway("plugin:cancel");
                return JSON.stringify({ id: task.id, status: task.status });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 编辑未完成任务
    supertask_edit: defineTool({
        description:
            "编辑当前项目目录中处于 pending、failed 或 dead_letter 状态的任务（自动锁定当前项目目录；不可修改运行中或终态任务，也不可修改 cwd 或 dependsOn）。",
        args: {
            id: tool.schema.number().int().positive().describe("要编辑的任务 ID"),
            name: tool.schema.string().trim().min(1).optional().describe("新的任务名称"),
            agent: tool.schema.string().trim().min(1).optional().describe("新的 Agent 名称"),
            model: tool.schema.string().trim().min(1).optional().describe("新的模型"),
            variant: tool.schema.string().trim().min(1).max(128).optional().describe("新的模型 variant"),
            clear_variant: tool.schema.boolean().optional().describe("清空任务级 variant"),
            prompt: tool.schema.string().trim().min(1).optional().describe("新的提示词"),
            category: tool.schema.enum(["translate", "generate", "review", "test", "general"]).optional().describe("新的任务分类"),
            importance: tool.schema.number().int().min(1).max(5).optional().describe("重要程度 1-5"),
            urgency: tool.schema.number().int().min(1).max(5).optional().describe("紧急程度 1-5"),
            batchId: tool.schema.string().trim().min(1).optional().describe("新的全局串行批次 ID"),
            clear_batch: tool.schema.boolean().optional().describe("清空批次 ID"),
            max_retries: tool.schema.number().int().min(0).max(1000).optional().describe("首次执行之外允许的重试次数"),
            retry_backoff_ms: tool.schema.number().int().min(0).max(86_400_000).optional().describe("重试退避基础间隔 ms"),
            timeout_ms: tool.schema.number().int().min(1000).max(604_800_000).optional().describe("任务硬超时 ms"),
            clear_timeout: tool.schema.boolean().optional().describe("清空任务级超时，改用 Gateway 默认值"),
        },
        async execute(args, context) {
            try {
                assertRuntimeWritable();
                if (args.batchId !== undefined && args.clear_batch) {
                    return JSON.stringify({ error: "batchId 和 clear_batch 不能同时使用" });
                }
                if (args.variant !== undefined && args.clear_variant) {
                    return JSON.stringify({ error: "variant 和 clear_variant 不能同时使用" });
                }
                if (args.timeout_ms !== undefined && args.clear_timeout) {
                    return JSON.stringify({ error: "timeout_ms 和 clear_timeout 不能同时使用" });
                }

                const update: EditableTaskUpdate = {};
                if (args.name !== undefined) update.name = args.name;
                if (args.agent !== undefined) update.agent = args.agent;
                if (args.model !== undefined) update.model = args.model;
                if (args.variant !== undefined || args.clear_variant) {
                    update.variant = args.clear_variant ? null : args.variant;
                }
                if (args.prompt !== undefined) update.prompt = args.prompt;
                if (args.category !== undefined) update.category = args.category;
                if (args.importance !== undefined) update.importance = args.importance;
                if (args.urgency !== undefined) update.urgency = args.urgency;
                if (args.batchId !== undefined || args.clear_batch) {
                    update.batchId = args.clear_batch ? null : args.batchId;
                }
                if (args.max_retries !== undefined) update.maxRetries = args.max_retries;
                if (args.retry_backoff_ms !== undefined) update.retryBackoffMs = args.retry_backoff_ms;
                if (args.timeout_ms !== undefined || args.clear_timeout) {
                    update.timeoutMs = args.clear_timeout ? null : args.timeout_ms;
                }

                const task = await TaskService.update(args.id, update, { cwd: context.directory });
                if (!task) {
                    return JSON.stringify({ error: `Task #${args.id} not found in current project or cannot be edited` });
                }
                await notifyGateway("plugin:edit");
                return JSON.stringify({ id: task.id, status: task.status, updated: true });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 克隆任务再跑
    supertask_clone: defineTool({
        description:
            "克隆当前项目目录中的任意任务（含已完成、失败或已取消任务）为新的 pending 任务（自动锁定当前项目目录），可选覆盖部分字段。",
        args: {
            id: tool.schema.number().int().positive().describe("源任务 ID"),
            name: tool.schema.string().trim().min(1).optional().describe("新任务名称"),
            agent: tool.schema.string().trim().min(1).optional().describe("覆盖 Agent 名称"),
            model: tool.schema.string().trim().min(1).optional().describe("覆盖模型"),
            variant: tool.schema.string().trim().min(1).max(128).optional().describe("覆盖模型 variant"),
            clear_variant: tool.schema.boolean().optional().describe("清空 variant"),
            prompt: tool.schema.string().trim().min(1).optional().describe("覆盖提示词"),
            category: tool.schema.enum(["translate", "generate", "review", "test", "general"]).optional().describe("覆盖分类"),
            importance: tool.schema.number().int().min(1).max(5).optional().describe("覆盖重要程度 1-5"),
            urgency: tool.schema.number().int().min(1).max(5).optional().describe("覆盖紧急程度 1-5"),
            batchId: tool.schema.string().trim().min(1).optional().describe("覆盖全局串行批次 ID"),
            clear_batch: tool.schema.boolean().optional().describe("清空批次 ID"),
            dependsOn: tool.schema.number().int().positive().optional().describe("设置新任务的依赖任务 ID"),
            max_retries: tool.schema.number().int().min(0).max(1000).optional().describe("覆盖最大重试次数"),
            retry_backoff_ms: tool.schema.number().int().min(0).max(86_400_000).optional().describe("覆盖重试退避基础间隔 ms"),
            timeout_ms: tool.schema.number().int().min(1000).max(604_800_000).optional().describe("覆盖任务硬超时 ms"),
            clear_timeout: tool.schema.boolean().optional().describe("清空任务级超时"),
        },
        async execute(args, context) {
            try {
                assertRuntimeWritable();
                if (args.batchId !== undefined && args.clear_batch) {
                    return JSON.stringify({ error: "batchId 和 clear_batch 不能同时使用" });
                }
                if (args.variant !== undefined && args.clear_variant) {
                    return JSON.stringify({ error: "variant 和 clear_variant 不能同时使用" });
                }
                if (args.timeout_ms !== undefined && args.clear_timeout) {
                    return JSON.stringify({ error: "timeout_ms 和 clear_timeout 不能同时使用" });
                }

                const overrides: TaskCloneOverrides = {};
                if (args.name !== undefined) overrides.name = args.name;
                if (args.agent !== undefined) overrides.agent = args.agent;
                if (args.model !== undefined) overrides.model = args.model;
                if (args.variant !== undefined || args.clear_variant) {
                    overrides.variant = args.clear_variant ? null : args.variant;
                }
                if (args.prompt !== undefined) overrides.prompt = args.prompt;
                if (args.category !== undefined) overrides.category = args.category;
                if (args.importance !== undefined) overrides.importance = args.importance;
                if (args.urgency !== undefined) overrides.urgency = args.urgency;
                if (args.batchId !== undefined || args.clear_batch) {
                    overrides.batchId = args.clear_batch ? null : args.batchId;
                }
                if (args.dependsOn !== undefined) overrides.dependsOn = args.dependsOn;
                if (args.max_retries !== undefined) overrides.maxRetries = args.max_retries;
                if (args.retry_backoff_ms !== undefined) overrides.retryBackoffMs = args.retry_backoff_ms;
                if (args.timeout_ms !== undefined || args.clear_timeout) {
                    overrides.timeoutMs = args.clear_timeout ? null : args.timeout_ms;
                }

                const cloned = await TaskService.clone(args.id, overrides, { cwd: context.directory });
                if (!cloned) {
                    return JSON.stringify({ error: "Task not found" });
                }
                await notifyGateway("plugin:clone");
                return JSON.stringify({
                    id: cloned.id,
                    clonedFrom: args.id,
                    status: cloned.status,
                });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 列出最近任务（精简摘要，不返回 64KB resultLog）
    supertask_list: defineTool({
        description:
            "列出当前项目目录最近的任务精简摘要（自动锁定当前项目目录，不返回巨型 resultLog；需要详细日志请调用 supertask_get 或 supertask_logs）。支持按状态、批次、Agent 和关键词筛选，按创建时间倒序。",
        args: {
            status: tool.schema
                .enum(["pending", "running", "done", "failed", "dead_letter", "cancelled"])
                .optional()
                .describe("按状态筛选"),
            batchId: tool.schema.string().trim().min(1).optional().describe("按批次 ID 筛选"),
            agent: tool.schema.string().trim().min(1).optional().describe("按 Agent 名称筛选"),
            search: tool.schema.string().trim().min(1).optional().describe("按名称、提示词、批次或任务 ID 搜索"),
            limit: tool.schema.number().int().min(1).max(1000).optional().describe("返回数量，默认 20"),
        },
        async execute(args, context) {
            try {
                const tasks = await TaskService.listCompact({
                    status: args.status,
                    batchId: args.batchId,
                    agent: args.agent,
                    search: args.search,
                    cwd: context.directory,
                    limit: args.limit ?? 20,
                });
                const compact = tasks.map((task) => ({
                    id: task.id,
                    name: task.name,
                    title: task.name,
                    status: task.status,
                    agent: task.agent,
                    model: task.model,
                    variant: task.variant,
                    category: task.category,
                    importance: task.importance,
                    urgency: task.urgency,
                    batchId: task.batchId,
                    dependsOn: task.dependsOn,
                    retryCount: task.retryCount,
                    maxRetries: task.maxRetries,
                    retryAfter: task.retryAfter,
                    templateId: task.templateId,
                    createdAt: task.createdAt,
                    startedAt: task.startedAt,
                    finishedAt: task.finishedAt,
                    promptPreview: truncateText(task.prompt, DEFAULT_PROMPT_PREVIEW_CHARS),
                    hasResultLog: task.hasResultLog,
                    resultSummary: extractResultSummary(task.resultLogPreview, {
                        preferPlainError: task.status === "failed" || task.status === "dead_letter",
                    }),
                }));
                return JSON.stringify(compact);
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 获取指定任务详情
    supertask_get: defineTool({
        description:
            "获取当前项目目录指定 ID 的任务完整排障详情（自动锁定当前项目目录），包含配置、重试状态、时间戳、结果摘要、截断尾部日志和最新一次执行记录（sessionId/exitCode/durationMs）。",
        args: {
            id: tool.schema.number().int().positive().describe("任务 ID"),
            log_tail_chars: tool.schema.number().int().min(200).max(16_000).optional().describe("返回的尾部日志最大字符数，默认 2000"),
        },
        async execute(args, context) {
            try {
                const task = await TaskService.getById(args.id, { cwd: context.directory });
                if (!task) {
                    return JSON.stringify({ error: "Task not found" });
                }
                const latestRun = await TaskRunService.getLatestByTaskId(task.id);
                const rawLog = latestRun?.log ?? task.resultLog;
                const { text: resultLog, truncated: resultLogTruncated } = truncateTail(
                    rawLog,
                    args.log_tail_chars ?? DEFAULT_GET_LOG_TAIL_CHARS,
                );
                const durationMs = latestRun?.startedAt && latestRun?.finishedAt
                    ? Math.max(0, latestRun.finishedAt.getTime() - latestRun.startedAt.getTime())
                    : null;

                return JSON.stringify({
                    id: task.id,
                    name: task.name,
                    title: task.name,
                    status: task.status,
                    prompt: task.prompt,
                    agent: task.agent,
                    model: task.model,
                    variant: task.variant,
                    cwd: task.cwd,
                    category: task.category,
                    importance: task.importance,
                    urgency: task.urgency,
                    batchId: task.batchId,
                    dependsOn: task.dependsOn,
                    retryCount: task.retryCount,
                    maxRetries: task.maxRetries,
                    retryBackoffMs: task.retryBackoffMs,
                    retryAfter: task.retryAfter,
                    timeoutMs: task.timeoutMs,
                    templateId: task.templateId,
                    scheduledAt: task.scheduledAt,
                    createdAt: task.createdAt,
                    startedAt: task.startedAt,
                    finishedAt: task.finishedAt,
                    resultSummary: extractResultSummary(rawLog, {
                        preferPlainError: task.status === "failed" || task.status === "dead_letter",
                    }),
                    resultLog,
                    resultLogTruncated,
                    latestRun: latestRun
                        ? {
                            id: latestRun.id,
                            status: latestRun.status,
                            sessionId: latestRun.sessionId,
                            model: latestRun.model,
                            variant: latestRun.variant,
                            startedAt: latestRun.startedAt,
                            finishedAt: latestRun.finishedAt,
                            exitCode: extractExitCode(latestRun.status, latestRun.log),
                            durationMs,
                        }
                        : null,
                });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 按需读取任务或执行记录尾部日志
    supertask_logs: defineTool({
        description:
            "按需读取当前项目目录任务的最新执行日志或指定 runId 的尾部日志（自动锁定当前项目目录），默认限制尾部行数与字符数以防撑爆上下文。",
        args: {
            id: tool.schema.number().int().positive().optional().describe("任务 ID（未传 runId 时自动读取该任务最新一次执行记录）"),
            runId: tool.schema.number().int().positive().optional().describe("指定执行记录 run ID"),
            tail_lines: tool.schema.number().int().min(1).max(500).optional().describe("尾部最大行数，默认 80"),
            tail_chars: tool.schema.number().int().min(100).max(32_000).optional().describe("尾部最大字符数，默认 8000"),
        },
        async execute(args, context) {
            try {
                if (args.id === undefined && args.runId === undefined) {
                    return JSON.stringify({ error: "Please specify id or runId" });
                }
                const tailLines = args.tail_lines ?? DEFAULT_LOGS_TAIL_LINES;
                const tailChars = args.tail_chars ?? DEFAULT_LOGS_TAIL_CHARS;

                if (args.runId !== undefined) {
                    const slice = await TaskRunService.getLogById(args.runId, {
                        tailLines,
                        cwd: context.directory,
                    });
                    if (!slice) return JSON.stringify({ error: "Run not found" });
                    if (args.id !== undefined && slice.taskId !== args.id) {
                        return JSON.stringify({ error: "Run does not belong to the specified task" });
                    }

                    const capped = slice.log.length > tailChars;
                    return JSON.stringify({
                        taskId: slice.taskId,
                        runId: slice.id,
                        status: slice.status,
                        sessionId: slice.sessionId,
                        totalLength: slice.totalLength,
                        truncated: slice.truncated || capped,
                        log: capped ? slice.log.slice(-tailChars) : slice.log,
                    });
                }

                const task = await TaskService.getById(args.id!, { cwd: context.directory });
                if (!task) return JSON.stringify({ error: "Task not found" });

                const latestMeta = (await TaskRunService.getLatestMetaByTaskIds([task.id], { includePreview: false })).get(task.id);
                if (latestMeta) {
                    const slice = await TaskRunService.getLogById(latestMeta.id, {
                        tailLines,
                        cwd: context.directory,
                        taskId: task.id,
                    });
                    if (slice) {
                        const capped = slice.log.length > tailChars;
                        return JSON.stringify({
                            taskId: task.id,
                            runId: slice.id,
                            status: slice.status,
                            sessionId: slice.sessionId,
                            totalLength: slice.totalLength,
                            truncated: slice.truncated || capped,
                            log: capped ? slice.log.slice(-tailChars) : slice.log,
                        });
                    }
                }

                const fallback = sliceTailLog(task.resultLog ?? "", tailLines, tailChars);
                return JSON.stringify({
                    taskId: task.id,
                    runId: null,
                    status: task.status,
                    sessionId: null,
                    totalLength: fallback.totalLength,
                    truncated: fallback.truncated,
                    log: fallback.log,
                });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    // 创建调度模板
    supertask_schedule: defineTool({
        description:
            "在当前 OpenCode 项目目录创建调度模板，用于定时/延迟/循环执行任务。支持 cron 表达式、一次性延迟和固定间隔循环。Gateway 会按模板自动生成任务到队列。",
        args: {
            name: tool.schema.string().trim().min(1).describe("模板名称"),
            agent: tool.schema.string().trim().min(1).describe("执行的 Agent 名称"),
            prompt: tool.schema.string().trim().min(1).describe("发送给 Agent 的完整提示词"),
            model: tool.schema.string().trim().min(1).optional().describe("使用的模型"),
            variant: tool.schema.string().trim().min(1).max(128).optional().describe("模型 variant，如 low、high、xhigh；仅在模型支持时使用"),
            category: tool.schema.enum(["translate", "generate", "review", "test", "general"]).optional().describe("任务分类"),
            importance: tool.schema.number().int().min(1).max(5).optional().describe("重要程度 1-5"),
            urgency: tool.schema.number().int().min(1).max(5).optional().describe("紧急程度 1-5"),
            batchId: tool.schema.string().trim().min(1).optional().describe("模板生成任务的全局串行批次 ID；跨项目的相同非空 batchId 实例不会同时执行；无批次时请省略"),
            schedule: tool.schema
                .object({
                    type: tool.schema.enum(["cron", "delayed", "recurring"]).describe("调度类型"),
                    cron_expr: tool.schema.string().optional().describe("cron 表达式（cron 类型必填，如 '0 9 * * 1-5'）"),
                    delay: tool.schema.string().optional().describe("延迟时间（delayed 类型必填），友好格式如 '30s' '5min' '1h' '2d'，也支持 ISO 8601 duration 如 'PT30M'"),
                    interval: tool.schema.string().optional().describe("循环间隔（recurring 类型必填），友好格式如 '1h' '30min' '5s'，也支持 ISO 8601 duration 如 'PT1H'"),
                })
                .describe("调度配置"),
            max_instances: tool.schema.number().int().min(1).max(1000).optional().describe("自动调度的活跃实例上限，默认 1；活跃实例包含排队、运行中和等待重试，手动立即运行不受此限制"),
            max_retries: tool.schema.number().int().min(0).max(1000).optional().describe("克隆给 task 的最大重试次数，默认 3"),
            retry_backoff_ms: tool.schema.number().int().min(0).max(86_400_000).optional().describe("克隆给 task 的退避基础间隔 ms，默认 30000"),
            timeout_ms: tool.schema.number().int().min(1000).max(604_800_000).optional().describe("克隆给 task 的硬超时 ms；未传则使用 Gateway 默认值"),
        },
        async execute(args, context) {
            try {
                assertRuntimeWritable();
                if (!args.schedule) {
                    return JSON.stringify({ error: "schedule is required" });
                }
                const scheduleType = args.schedule.type;

                const cronExpr = args.schedule.cron_expr;
                let intervalMs: number | null = null;
                let runAt: number | null = null;

                if (scheduleType === "delayed" && args.schedule.delay) {
                    const delayMs = parseDuration(args.schedule.delay);
                    if (delayMs === null) {
                        return JSON.stringify({ error: `Invalid delay format: "${args.schedule.delay}". Use formats like "30s", "5min", "1h", "2d"` });
                    }
                    runAt = Date.now() + delayMs;
                }

                if (scheduleType === "recurring" && args.schedule.interval) {
                    intervalMs = parseDuration(args.schedule.interval);
                    if (intervalMs === null) {
                        return JSON.stringify({ error: `Invalid interval format: "${args.schedule.interval}". Use formats like "30s", "5min", "1h", "2d"` });
                    }
                }

                const tmpl = await TaskTemplateService.create({
                    name: args.name,
                    agent: args.agent,
                    prompt: args.prompt,
                    model: args.model,
                    variant: args.variant,
                    category: args.category ?? "general",
                    importance: args.importance ?? 3,
                    urgency: args.urgency ?? 3,
                    cwd: context.directory,
                    batchId: args.batchId,
                    scheduleType,
                    cronExpr,
                    intervalMs,
                    runAt,
                    maxInstances: args.max_instances,
                    maxRetries: args.max_retries,
                    retryBackoffMs: args.retry_backoff_ms,
                    timeoutMs: args.timeout_ms,
                });
                await notifyGateway("plugin:schedule");
                return JSON.stringify({
                    id: tmpl.id,
                    status: "created",
                    scheduleType: tmpl.scheduleType,
                    nextRunAt: tmpl.nextRunAt,
                    enabled: tmpl.enabled,
                });
            } catch (error) {
                return JSON.stringify({
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),

    supertask_upgrade: defineTool({
        description:
            "升级 SuperTask 插件。通过 OpenCode 刷新插件缓存，校验新版构建产物后重启 Gateway。当用户说'升级插件'、'更新 supertask'、'upgrade'时使用。",
        args: {},
        async execute() {
            try {
                const currentVersion = getPackageVersion();
                const result = _executeUpgrade({
                    fallbackPreviousVersion: currentVersion,
                    onStage: (stage) => {
                        if (stage === "installing-plugin") {
                            console.log("[supertask] Updating OpenCode plugin cache...");
                        }
                    },
                });

                switch (result.status) {
                    case "blocked":
                        return JSON.stringify({
                            success: false,
                            error: result.error,
                            hint: "请从外部终端执行 `supertask upgrade`，或在非队列 OpenCode 会话中调用升级工具。",
                        });
                    case "up-to-date":
                        return JSON.stringify({
                            success: true,
                            upToDate: true,
                            before: result.before,
                            after: result.after,
                            restarted: false,
                            cli: result.cli,
                            message: `SuperTask 已是最新版本 ${result.targetVersion}，Gateway 未重启。`,
                        });
                    case "upgraded":
                        if (result.after !== currentVersion) {
                            _initialized = false;
                            _upgradedTargetVersion = result.after;
                            _writeBlockedReason = `SuperTask 已升级到 ${result.after}，当前会话仍运行旧版插件 ${currentVersion}；请重启 OpenCode 后再写入队列`;
                        }
                        return JSON.stringify({
                            success: true,
                            before: result.before,
                            after: result.after,
                            restarted: result.restarted,
                            cli: result.cli,
                            message: result.after !== currentVersion
                                ? `SuperTask 已从 ${result.before ?? "unknown"} 升级到 ${result.after}，Gateway 已重启，全局 CLI 已同步或本机未安装 CLI。请重启 opencode 以加载新版插件。`
                                : `SuperTask ${result.after} 已完成同步修复。`,
                        });
                    case "partial":
                        if (result.after !== currentVersion) {
                            _initialized = false;
                            _upgradedTargetVersion = result.after;
                            _writeBlockedReason = `SuperTask 已升级到 ${result.after}，当前会话仍运行旧版插件 ${currentVersion}；请重启 OpenCode 后再写入队列`;
                        }
                        return JSON.stringify({
                            success: false,
                            partial: true,
                            before: result.before,
                            after: result.after,
                            restarted: result.restarted,
                            error: `插件和 Gateway 已升级，但全局 CLI 更新失败：${result.cliError}`,
                            hint: `请执行 npm install -g opencode-supertask@${result.after} 或 bun add -g opencode-supertask@${result.after}，然后运行 supertask doctor。`,
                        });
                    case "failed": {
                        return JSON.stringify({
                            success: false,
                            error: result.error,
                            ...(result.phase === "plugin-install"
                                ? { hint: "Query npm dist-tags.latest, then install that exact version with opencode plugin." }
                                : {}),
                        });
                    }
                }
            } catch (error) {
                return JSON.stringify({
                    success: false,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
        },
    }),
};

export const SuperTaskPlugin: Plugin = async () => {
    return {
        async config() {
            ensureInit();
        },

        async "experimental.chat.system.transform"(_input, output) {
            output.system.push(SYSTEM_INSTRUCTION);
        },

        tool: TOOLS,
    };
};

interface V2ToolEditor {
    add(tool: {
        name: string;
        description: string;
        input: Record<string, unknown>;
        execute(input: unknown): Promise<{ content: string }>;
    }): void;
}

/** OpenCode 2.x promise 插件上下文中本插件用到的最小子集（@opencode/plugin/promise）。 */
export interface V2PluginContext {
    readonly location: { readonly directory: string };
    readonly tool: { transform(callback: (editor: V2ToolEditor) => void): Promise<unknown> };
    readonly session: {
        hook(name: "context", callback: (event: { system: Array<{ type: "text"; text: string }> }) => void): Promise<unknown>;
    };
}

export async function setupSuperTaskV2(context: V2PluginContext): Promise<void> {
    ensureInit();
    const scope: ToolScope = { directory: context.location.directory };
    await context.tool.transform((editor) => {
        for (const [name, definition] of Object.entries(TOOLS)) {
            editor.add({
                name,
                description: definition.description,
                input: definition.jsonSchema(),
                execute: async (input) => ({ content: await definition.run(input, scope) }),
            });
        }
    });
    await context.session.hook("context", (event) => {
        event.system.push({ type: "text", text: SYSTEM_INSTRUCTION });
    });
}

/**
 * OpenCode 1.2.20+ 读取 default.server；OpenCode 2.x 读取 default.setup。
 * 同一份默认导出同时满足两代加载器，且 1.x 检测到 default 后不会再把具名导出当插件执行。
 */
export default {
    id: "opencode-supertask",
    server: SuperTaskPlugin,
    setup: setupSuperTaskV2,
};
