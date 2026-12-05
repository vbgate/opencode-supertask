# SuperTask

<p align="center"><strong>OpenCode 本地自治 Agent 任务编排与控制中枢 — 排得上、定得准、看得见、可恢复。</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/opencode-supertask"><img alt="npm 版本" src="https://img.shields.io/npm/v/opencode-supertask.svg"></a>
  <a href="https://opensource.org/licenses/MIT"><img alt="MIT 许可证" src="https://img.shields.io/badge/License-MIT-yellow.svg"></a>
</p>

<p align="center">
  <a href="https://github.com/vbgate/opencode-supertask#readme">English</a> | <strong>简体中文</strong>
</p>

SuperTask 是面向 OpenCode Agent 的本地**自治任务编排与控制中枢（Autonomous Task Control Plane）**。它把一次性的 `opencode run` 升级为可持续运行的事件驱动 Agent 作业系统：持久化 SQLite WAL 队列、定时调度、指数退避重试、全局批次串行、实时 SSE 日志流、12 个原生插件工具与三段式本地 Web 控制台，一套全有。

OpenCode 能立刻运行一个 Agent；SuperTask 负责在终端关闭、进程失败或机器重启之后，仍然按优先级与依赖持续推进，并在有界的 65,536 字符日志尾部内沉淀完成步骤、Token、费用、工具调用与可复现命令。

## 为什么需要 SuperTask？

| 你的需求 | 更合适的工具 |
| --- | --- |
| 立即运行一次 Agent | `opencode run` |
| 固定时间运行少量固定命令 | `cron`、`launchd`、`systemd` 或 GitHub Actions |
| 定时重启一个长期进程 | PM2 `cron_restart` |
| 管理不断变化、需要状态、重试、优先级和历史的 Agent 任务 | **SuperTask** |

SuperTask 不是给 cron 套一层壳。定时器生成的也是普通持久任务，所以手动任务与定时任务共用并发、重试、取消、依赖和历史记录规则。

## 你会得到什么

| 能力 | 实际价值 |
| --- | --- |
| 高性能 SQLite WAL 队列 | 任务及每次执行写入 SQLite WAL；`0009` 覆盖索引让 10K 任务 / 50K 运行库仍保持亚毫秒级派发 |
| 完整适配 OpenCode 1.x 与 2.4.3+ | 运行时识别主版本，2.x 自动使用 `--standalone`、`--title=<name>`、`--` 提示词分隔、`-m provider/model#variant` 与 `api agent.list`/`model.list`（过滤禁用模型） |
| 事件驱动零轮询空等 | `GatewayEventBus` + `/api/internal/wake` 在入队/重试/触发时即时唤醒 Worker（实测 p50 33ms 启动） |
| 三种定时方式 | Cron、延迟执行一次、固定间隔循环，支持 `maxInstances` 上限与立即手动触发 |
| 自动与批量恢复 | 重试预算、指数退避、死信级联收敛、不受勾选顺序影响的批量取消/重试与一键克隆 |
| 可控执行 | 全局并发、优先级、同项目依赖关系和全局同批次串行 |
| 安全进程管理 | 每 run 唯一 UUID `gated-v3-token-guardian`、Unix 进程组排空双向确认与退出后内核复核 |
| 实时可观测执行 | SSE 实时日志流（`/api/runs/:id/stream` 与 `supertask logs --follow`）、OpenCode 2.4.3 步骤/Token/费用/工具报错解析、Session 续跑与历史真实命令 |
| 三段式本地控制中枢 | 左栏项目与 7 天指标 + Gateway 脉搏、单行顶栏与服务端搜索、非模态右侧 Inspector 抽屉、多选批量操作与先备份后维护数据库 |

## 三分钟开始使用

### 1. 安装同一个精确版本

```bash
VERSION="$(npm view opencode-supertask dist-tags.latest)"
npm install -g "opencode-supertask@$VERSION"
opencode plugin "opencode-supertask@$VERSION" --global --force
```

OpenCode 2.x（已完整实测 v2.4.3）请把最后一行换成 `opencode plugin add "opencode-supertask@$VERSION"`。SuperTask 在运行时识别 OpenCode 主版本，同时支持 1.x（1.2.20+）与 2.x；`supertask upgrade` 在两种配置格式下都只保留一条固定版本的插件声明。

固定精确版本可以保证 OpenCode 插件、全局 CLI 和 Gateway 使用同一份构建。不要在 `opencode.json` 中改成裸包名或 `@latest`。

### 2. 重启 OpenCode，再启动 Gateway

```bash
supertask install   # 推荐：PM2 开机启动、崩溃恢复和日志轮转
```

开发时也可以前台运行：

```bash
supertask gateway
```

插件不会在 OpenCode 启动时静默安装全局服务。只有显式运行 `supertask install` 才会配置 PM2。

### 3. 直接让 OpenCode 创建任务

```text
创建一个名为“检查 API 错误”的 SuperTask。
使用当前项目的 build Agent，失败重试两次，现在执行。
```

OpenCode 会获得 **12 个原生 `supertask_*` 插件工具**（`add/next/status/retry/cancel/edit/clone/list/get/logs/schedule/upgrade`）。任务目录严格锁定自 OpenCode 工具上下文，不信任模型传入的工作目录；运行态与终态写入（`start`/`done`/`fail`）仍由 Gateway 独占。

### 4. 看着它跑完

```bash
supertask status
supertask list --limit 10
supertask ui
```

控制台地址：<http://127.0.0.1:4680>。

## 工作原理

```mermaid
flowchart LR
    A[OpenCode 12 工具 / CLI / Web] --> B[SQLite WAL 索引队列]
    A -. "/api/internal/wake" .-> E[GatewayEventBus]
    B --> C[单实例 Gateway]
    C --> D[Worker + Guardian]
    C --> F[Scheduler]
    C --> G[Watchdog]
    E --> D
    D --> H[opencode run 1.x / 2.x]
    H --> I[执行历史与 SSE 实时流]
```

单实例 Gateway 独占 `running` 与常规执行终态（`done`/`failed`/自动重试）；客户端负责创建、编辑、取消、重试与查询（`run abandon` 仅作为旧版 NULL 协议隔离 run 的人工强确认关闭入口），执行记录状态为 `running | done | failed`。外部写入会 best-effort 触发内部唤醒消除轮询空等，Web 控制台与 `supertask logs --follow` 通过 SSE 实时接收事件与日志。

## 实测性能（10K 任务 / 50K 执行记录，~229 MB 盘上 SQLite 库）

同一份 10K 任务 / 50K 运行盘上库在 `0009` 索引 + `GatewayEventBus` + CLI 分块懒加载改造前后的同口径实测对比：

| 路径 / 指标 | 改造前基线 | 当前实测（p50） | 提速 / 改善 |
| --- | ---: | ---: | ---: |
| `TaskService.next(excludedBatchIds=2)` | 5,158–6,974 ms | **0.067 ms** | **77,000x+** |
| `TaskService.claimNext()`（含写事务） | 5,157.94 ms | **0.336 ms** | **15,351x** |
| `TaskRunService.listMeta({ limit: 50 })` | 188.46 ms | **0.224 ms** | **841x** |
| `TaskService.list({ activeExecution })` | 51.70 ms | **0.076 ms** | **680x** |
| `Dashboard SSR GET /`（首页 HTML 体积） | 268.1 KB | **83.6 KB**（Sprite + 共享菜单 + 拆分 i18n） | 体积 **-68.8%** |
| `Dashboard SSR GET /runs` | 188.46 ms（634.9 KB） | **4.94 ms（105.6 KB）** | **38.2x**（体积 **-83.4%**） |
| `TaskService.dashboardOverview()`（缓存命中） | ~50 ms 冷聚合 | **~0.04 ms**（同快照事务缓存） | 热命中 **1,000x+** |
| `initDb()` 盘上库重开（`PRAGMA user_version` 快路径） | 24.70 ms | **0.429 ms** | **57.6x** |
| 入队 → OpenCode 启动延迟（`pollIntervalMs=1000`） | ~500 ms 平均 / 1,000 ms 最坏 | **33 ms**（轮询空等归零） | **~15x** 端到端 |
| CLI 入口体积（`dist/cli/index.js`）与 `--version` | 992.3 KB / 28.9 ms | **181.1 KB / 17.6 ms** | 体积 **-81.7%** / 启动 **-39%** |

## 多种使用方式

### 在 OpenCode 中说自然语言

```text
用 build Agent、provider/model 模型和 high variant 执行一次安全审查。

每个工作日上午 9 点，为当前项目创建一条汇报任务。

列出当前项目失败的任务，重试其中可以恢复的任务。

检查 release 批次是否正在其他项目中运行。
```

可用插件工具（共 12 个；刻意不暴露 `start`/`done`/`fail`，且 `supertask_clone` 默认清空 `dependsOn`，需要依赖时显式传入）：

```text
supertask_add       supertask_edit      supertask_clone    supertask_cancel
supertask_retry     supertask_logs      supertask_list     supertask_get
supertask_next      supertask_status    supertask_schedule supertask_upgrade
```

### 使用 CLI

```bash
# 创建任务（长提示词支持 --prompt-file）
supertask add --name "安全审查" --agent build \
  --model openai/gpt-5.6-sol --variant xhigh \
  --prompt-file ./prompts/security-review.md \
  --importance 5 --urgency 4 --max-retries 2 \
  --retry-backoff 30s --timeout 30min

# 创建、编辑与立即触发定时任务
supertask template add --name "工作日汇报" --agent build \
  --model openai/gpt-5.6-sol --variant high \
  --prompt "汇总项目的重要变化" \
  --type cron --cron "0 9 * * 1-5"
supertask template edit --id 1 --cron "30 9 * * 1-5"
supertask template trigger --id 1

# 搜索、实时追日志、克隆与恢复
supertask status
supertask list --search "安全" --agent build --all --limit 20
supertask logs --id 42 --tail 100 --follow
supertask clone --id 42 --name "安全审查（复跑）"
supertask retry --id 42
supertask cancel --id 42
```

交互式终端自动展示紧凑易读的摘要与表格，非 TTY 管道及显式 `--json` 在非流式命令下始终输出可解析 JSON（`supertask logs --follow` 会持续输出原始日志行）。运行 `supertask --help` 或 `supertask <命令> --help` 查看完整参数（支持 `auto`、`zh-CN` 和 `en`）。

## Web 控制台

三段式控制中枢 Dashboard 通过声明式单文件多语言注册表（`src/web/locales/`）支持简体中文（`zh-CN`）、英文（`en`）与西班牙语（`es`），同时提供深浅主题与实时 SSE 推送（`/api/events` 与 `/api/runs/:id/stream`），包含四个聚焦页面：

| 页面 | 用途 |
| --- | --- |
| 任务队列 | 左侧项目栏（7 天指标、Gateway 脉搏与底部语言/主题切换）、单行顶栏搜索与正文分段状态筛选、多选批量重试/取消/删除、一键克隆与非模态右侧 Inspector 抽屉 |
| 定时任务 | 创建和编辑 cron、延迟、循环模板；“立即运行”仍然进入统一队列 |
| 执行记录 | 轻量化 `/runs` 列表，按需拉取 `/api/runs/:id/log` 行内展开、运行中实时 SSE 流式日志、OpenCode 2.4.3 步骤/Token/费用/工具报错解析、Session 续跑与历史真实命令 |
| 系统状态 | 已保存/生效配置卡并入四组件健康度网格、并发调优，以及先备份后维护数据库 |

项目选择器会读取目标目录真实的 OpenCode 能力目录（1.x：`agent list` / `models --verbose`；2.x：`api agent.list` / `api model.list` 并过滤 `enabled === false` 模型且短时缓存 30s），表单只展示本机可用模型、各模型声明的 variants 和可以直接运行的 Agent。variant 留在默认值时不会传 `--variant`，继续跟随 Agent/模型配置。

## 平台级集成（纯 HTTP / SSE / Webhook 契约）

SuperTask 除了独立使用，也可以作为底层 AI Agent 调度引擎被上层平台（例如多租户企业级 Agent OS）通过单一 HTTP / SSE / Webhook 契约集成——上层平台无需直读 `supertask.db`、无需 `execFile` 调 CLI、也无需读磁盘配置文件：

- **可选 Bearer 鉴权**：配置 `SUPERTASK_API_TOKEN` 后，所有 `/api/*` 接口（含 SSE 流）及 SSR 控制台页面（`/`、`/templates`、`/runs`、`/system`）均强制校验 `Authorization: Bearer <token>`，`GET /health`（透出 `maxConcurrency`）与 `/assets/*` 保持公开。本机浏览器直接打开 Dashboard 时留空即可；CLI `logs --follow` 与内部唤醒在发送 Token 前会以 `redirect: 'error'` 先核对 `/health` 与本地 ready `gateway_lock` 的 `pid`/`readyAt`/`dbPath`。
- **按工作目录隔离的 REST / SSE 接口**：`GET /api/templates?cwd=&enabled=&limit=&offset=&page=`、`GET /api/tasks?cwd=...`、`GET /api/stats?cwd=...`、`GET /api/runs/by-session/:sessionId?cwd=...`（经 `0011` 索引加速并返回 `runStatus` 与 `taskStatus`）、`GET /api/events?cwd=...`（严格 fail-closed 跨项目隔离，批量操作按 `cwd` 分组独立广播）与 `GET /api/runs/:id/stream`。
- **不透明 `metadata` 字段**：任务与模板支持挂载不超过 16 KB 的调用方自定义 JSON（如归属人、应用标识等），定时触发与手动试跑时自动继承模板元数据。
- **生命周期 Webhook 回调**：配置 `SUPERTASK_WEBHOOK_URL`（可选配 `SUPERTASK_WEBHOOK_SECRET` 启用 HMAC-SHA256 `X-SuperTask-Signature` 签名）后，Gateway 在 `task.done`、`task.failed`、`task.dead_letter`（含降预算耗尽与依赖级联死信）、`task.cancelled` 时异步回调上层平台，内置 `redirect: 'error'`、OpenCode 2.4.3 `tool_use` 报错摘要提取与停机优雅排空（`drainPendingWebhooks`）。所有子进程（Worker、版本与目录探测）启动前统一经 `src/core/env-sanitize.ts` 剥离网关与服务端密钥。
- **常驻 OpenCode 2.x Server 执行器（可选开关）**：配置 `SUPERTASK_RUNNER=opencode-server`、`OPENCODE_URL`、`OPENCODE_PASSWORD`（或 `OPENCODE_SERVER_PASSWORD`）及可选 `SUPERTASK_DEFAULT_MODEL` 后，Worker 直接复用常驻 OpenCode 2.x HTTP/SSE 服务（兼容 `v2.0.32`–`v2.4.x`）执行任务，零冷启动、支持子代理权限/提问拦截与 Watchdog 远端中断确认恢复；默认仍为 `opencode-cli`。

## 可靠不是一句口号

- SQLite `BEGIN IMMEDIATE` 保护单 Gateway 锁和全局批次串行。
- 候选筛选与 `running` 转换在同一个即时事务完成，并发编辑无法改写已经抢占的任务。
- 每次执行都有唯一 launcher 身份和独立 Unix 进程组。
- launcher 证明整组进程排空后，任务才会结算。
- 进程隔离边界止于该组；主动调用 `setsid()` 或以 detached daemon 方式离组的后代必须自行管理生命周期。
- 无法证明进程归属时，取消和停机保持保守，不误杀、不重复跑。
- `supertask doctor` 检查 OpenCode、精确插件、缓存、CLI、Gateway 包、ready 锁、SQLite、Dashboard 和 PM2 环境。
- 数据库清空和恢复采用事务、先备份、包含 WAL 一致数据，并拒绝运行中任务。

详细保证与恢复规则见[当前架构](docs/architecture.md)和[运行与排障手册](docs/operations.md)。

## 升级与诊断

```bash
supertask upgrade          # 仅在版本或组件漂移时更新
supertask upgrade --force  # 同版本重装、刷新环境并重启
supertask doctor
supertask doctor --smoke --smoke-agent build --smoke-model provider/model --smoke-variant high
```

所有组件已经匹配 npm `latest` 时，普通升级直接返回，不重启 Gateway。`doctor --smoke` 会产生一次真实模型调用，普通 `doctor` 不调用模型。

## 运行要求

- OpenCode
- Bun 1.1.45 或更高版本
- 按本文方式安装和升级需要 Node.js/npm
- Gateway 任务执行当前支持 macOS 和 Linux

Windows Worker 在 Job Object 能提供等价的受管进程隔离与可恢复排空证明前保持禁用。前台运行 Gateway 时不依赖 PM2。

## 从源码安装

```bash
git clone https://github.com/vbgate/opencode-supertask.git
cd opencode-supertask
bun install
bun run build
```

让 OpenCode 直接加载构建后的插件文件：

```json
{
  "plugin": [
    "file:///home/user/src/opencode-supertask/dist/plugin/supertask.js"
  ]
}
```

重启 OpenCode，然后在仓库目录执行 `bun run gateway`。

## 对 AI 友好的设计

- 工具描述包含定时、重试、全局批次、依赖和项目作用域语义。
- 插件工具使用 OpenCode 上下文目录，拒绝模型伪造工作目录。
- CLI 命令在交互式终端输出简洁可读的中英文摘要，在非 TTY 管道或显式 `--json` 下保持完整 JSON 兼容。
- `AGENTS.md` 为编码 Agent 记录架构不变量、测试规则、发布流程和禁止的危险捷径。
- 每次执行记录真实 executable、参数、模型、variant、Agent 和工作目录，方便 AI 精确复现和诊断。

## 文档

- [运行与排障手册](docs/operations.md)
- [当前架构与决策](docs/architecture.md)
- [更新记录](CHANGELOG.md)
- [文档索引](docs/README.md)
- [贡献者与 Agent 规则](AGENTS.md)

## 开发

```bash
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:tests
bun run lint
bun run build
bun test
bun run test:coverage
bun run test:browser
bun run package:smoke
bun scripts/opencode-compat-smoke.ts
```

项目已移除 GitHub Actions CI 工作流（`.github/workflows/ci.yml`）；`publish.yml` 仅在创建 GitHub Release 或手动 `workflow_dispatch` 时执行构建打包与 npm OIDC 发布。发布前需在本地或受控环境跑完上述全部验证，并在最低支持版本 Bun 1.1.45 上执行 `scripts/launcher-ipc-smoke.ts`。

## 许可证

MIT
