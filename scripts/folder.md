# scripts/ 目录文档

> [输入]: 构建产物、真实 OpenCode 可执行文件、隔离临时目录
> [输出]: 发布前兼容、打包安装与 IPC 冒烟验证结果
> [定位]: 本地与受控环境的端到端冒烟验证脚本（均不调用真实付费模型）

## 文件

| 文件 | 用途 |
|------|------|
| `opencode-compat-smoke.ts` | 先 `bun run build`；用真实 OpenCode 1.x/2.x 可执行文件、隔离 XDG 目录与本地假模型验证插件建任务、Gateway 执行、`--title=`/`--` 参数、Session 捕获与继续会话（不调用真实模型） |
| `package-install-smoke.ts` | `npm pack` 后隔离安装，验证 CLI、migration 与插件入口 |
| `launcher-ipc-smoke.ts` | 在指定 Bun 版本（含最低支持版本 1.1.45）上验证构建后 launcher 排空证明双向 IPC 握手 |
