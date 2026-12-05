# src/ 目录文档

> [输入]: 命令行参数、HTTP 请求、MCP 插件调用
> [输出]: 任务 CRUD 操作、Gateway 调度、Web Dashboard
> [定位]: 项目核心源码，包含所有业务逻辑

## 子目录

| 目录 | 职责 | 入口文件 |
|------|------|---------|
| `cli/` | Commander CLI 命令行工具（按子命令懒加载分块） | `cli/index.ts` |
| `core/db/` | 数据库连接、Schema、迁移 | `core/db/index.ts` |
| `core/services/` | 业务服务层 | `core/services/task.service.ts` |
| `gateway/` | 单实例 Gateway（Worker + Scheduler + Watchdog + EventBus + Dashboard） | `gateway/index.ts` |
| `web/` | Hono 三段式实时 Web Dashboard（SSE + ETag 资产 + 非模态 Inspector） | `web/index.tsx` |
| `worker/` | Worker 并发池，经 guardian launcher 执行目标 Agent | `worker/index.ts` |
| `daemon/` | 可选 PM2 守护层（按 cli/scope/startup/lifecycle 拆分）与升级编排 | `daemon/pm2.ts` |

## 核心文件

| 文件 | 用途 |
|------|------|
| `core/backoff.ts` | 统一指数退避算法 |
| `core/cron-parser.ts` | cron 表达式校验与下一次运行时间 |
| `core/duration.ts` | CLI 友好时长与 ISO 8601 解析 |
| `core/process-control.ts` | 校验并终止 Worker/Watchdog 记录的受管进程组 |
| `core/env-sanitize.ts` | 统一剥离网关/服务端密钥（`SUPERTASK_API_TOKEN`/`WEBHOOK`/`OPENCODE_*PASSWORD`）的子进程环境构造 |
| `core/metadata.ts` | 不透明任务/模板 `metadata` JSON 校验（≤16 KB）与安全解析 |
| `core/opencode-cli.ts` | OpenCode 1.x/2.x 差异的唯一入口：可执行文件、版本探测、按版本生成 `run` 参数（2.x 含 `--standalone`/`--title=`/`--`） |
| `core/opencode-catalog.ts` | 按版本读取项目可用的 Agent、模型与 variants（2.x 过滤 `enabled === false` 并 30s 缓存） |
| `worker/run-output.ts` | 环形数组按行收集 OpenCode 输出尾部，锁定首个顶层 Session ID |
| `core/services/task-template.service.ts` | 调度模板 CRUD + 计算下次运行时间 |
| `cli/database-output.ts` | 数据库维护命令的人类可读/JSON 双格式输出 |
| `cli/output.ts` | 常规 CLI 命令的 TTY 紧凑人类可读输出与非 TTY/`--json` 兼容层 |
| `cli/logs.ts` | `supertask logs [--follow]` 日志读取、Gateway 身份核验与 SSE/轮询跟随 |
| `cli/gateway-wake.ts` | 写入队列后对本机 Gateway 的 best-effort `/api/internal/wake` 唤醒 |
| `cli/validation.ts` | CLI ID、整数范围与任务状态的严格解析 |
| `gateway/config.ts` | Gateway 配置加载、校验与 v1 兼容 |
| `gateway/events.ts` | `GatewayEventBus`：按 `cwd` 隔离的全局/单 run 事件广播、环形日志缓冲与零空等唤醒 |
| `gateway/webhook.ts` | 任务生命周期异步 Webhook 回调（HMAC-SHA256、`redirect: 'error'`、2.4.3 工具报错摘要、停机排空） |
| `worker/runners/opencode-server.ts` | 可选常驻 OpenCode 2.x HTTP/SSE Runner（`SUPERTASK_RUNNER=opencode-server`）、子会话跟踪与远端中断 |
| `gateway/health.ts` | ready 锁与内部循环健康快照 |
| `gateway/scheduler/job-templates.ts` | 模板克隆 + `maxInstances` 检查 |
| `gateway/watchdog/heartbeat.ts` | 心跳超时检测 + kill + 重试/死信 |
| `gateway/watchdog/cleanup.ts` | 过期记录清理 |
| `web/log-presenter.ts` | OpenCode 1.x/2.x JSONL 结构化解析（步骤、Token、费用、工具调用与报错） |
| `web/payload.ts` | Web API 任务/模板/克隆载荷校验 |
| `web/assets/` | 独立 ETag 缓存的 `styles.ts` 与 `client.ts` |
| `web/locales/` | 声明式多语言注册表与单文件词典（`en.ts` / `zh-CN.ts` / `es.ts`，缺失键自动回退 `en`） |
| `daemon/pm2-{cli,scope,startup,lifecycle}.ts` | PM2 命令封装、作用域/锁解析、LaunchAgent 启动项与安全替换回滚 |
| `daemon/update.ts` | `executeUpgrade()` 升级状态机、OpenCode 插件同步与全局 CLI 同步 |

架构和运行语义以 [`docs/architecture.md`](../docs/architecture.md) 为准。

## 路径别名

```json
{
  "@core/*": "src/core/*",
  "@worker/*": "src/worker/*",
  "@gateway/*": "src/gateway/*",
  "@web/*": "src/web/*",
  "@plugin/*": "plugin/*"
}
```
