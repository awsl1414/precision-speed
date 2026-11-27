# Precision Speed · 微信网络测速小程序

Precision Speed 用于测量手机当前网络到测速服务的表现。首版提案拟提供一键测速，显示请求延迟（ms）、下载速率和上传速率（Mbps），并在开始前提示流量消耗。

项目使用 `weapp-vite`、`wevu` 和 Vue SFC。当前首页仍是模板示例，测速流程和服务端点待实现。首版范围、测量口径和真机验收见 `add-network-speed-test`。 [OpenSpec 变更目录](openspec/changes/)

## 分支约定

- `dev` 用于日常开发，功能和修复从此分支开始。
- `main` 是稳定分支，接收在 `dev` 上验证通过的变更。

## 本地开发

```bash
pnpm install
pnpm dev
pnpm open
```

`pnpm dev:open` 可以启动开发构建并打开微信开发者工具。打开 IDE 前需登录并启用服务端口。源码位于 `src/`，小程序配置入口是 `weapp-vite.config.ts`。开发者工具写入的 `project.private.config.json` 由 Git 忽略。

| 命令 | 用途 |
| --- | --- |
| `pnpm build` | 构建微信小程序 |
| `pnpm typecheck` | 检查小程序类型 |
| `pnpm lint` | 检查代码风格 |
| `pnpm dev:web` / `pnpm build:web` | Web 预览与构建 |

## 项目规则与规格

项目命令使用 PATH 中的 RuleSync 和 OpenSpec CLI。

- 修改 `.rulesync/rules/` 后，运行 `pnpm rulesync` 生成 `AGENTS.md` 和 Claude Code 的规则入口。`pnpm rulesync:check` 检查配置和生成结果。 [项目规则源文件](.rulesync/rules/overview.md)
- `openspec/specs/` 保存已交付的行为规格，`openspec/changes/` 保存进行中的提案、规格增量、设计和任务。用 `pnpm spec:list` 查看变更，用 `pnpm spec` 校验。实现并验证后，通过 `openspec archive <名称>` 将变更归档并同步规格。
- 所有项目技能在 `rulesync.jsonc` 的 `sources` 声明，`rulesync.lock` 固定上游提交和内容哈希。运行 `pnpm rulesync:install` 从锁文件恢复技能。Pi 和 Codex 共用 `.agents/skills/`，Claude Code 从 `.claude/skills/` 加载。 [技能来源](rulesync.jsonc) · [Pi 技能文档](https://docs.pi.dev/latest/skills)
- Orca 从主工作树按 `.worktreeinclude` 将共享技能和 RuleSync 下载缓存复制到新 worktree。 [同步清单](.worktreeinclude) · [Orca worktree 文档](https://orca.dev/docs/model/worktrees)

## 项目调试工具

MCP 源配置在 `.rulesync/mcp.jsonc`。`pnpm rulesync` 为 Codex、Claude Code 和 Pi 生成项目级配置。先安装项目依赖，再重启客户端加载 MCP。 [MCP 源配置](.rulesync/mcp.jsonc)

- `weapp-vite` 用于检查小程序项目、构建产物和微信开发者工具。需要操作 IDE 的工具依赖已登录的微信开发者工具和已启用的服务端口。
- `vue-devtools` 随 `pnpm dev:web` 启动的 Vite DevTools 工作，仅发现当前工作树的开发服务。Vue 组件树依赖标准 Vue 应用实例，当前小程序 Web 预览的页面由 Wevu 运行时挂载。 [Vue DevTools 文档](https://devtools.vuejs.org/guide/agents)
- `figma-console` 通过本机 Desktop Bridge 连接 Figma，启动配置将 Figma REST Token 置空。在 Figma Desktop 中打开设计文件，运行已配置的 Desktop Bridge，再用 `figma_get_status` 查看连接。项目技能包含可用 Plugin API 执行的设计工作流。 [Figma Console MCP](https://github.com/southleft/figma-console-mcp) · [Southleft 技能](https://github.com/southleft/figma-console-mcp-skills)

微信开发者工具冷启动修复随 `pnpm install` 应用。macOS 使用官方 `cli auto` 建立 WebSocket，按 CLI 返回的实际端口连接，并等待 AppService 就绪后登记会话。等待监听和校验服务进程各有独立的时限。使用相同依赖版本的其他项目可复用 `patchedDependencies` 声明的三个补丁。 [pnpm 配置](pnpm-workspace.yaml)

## 技术文档

- 本地文档入口 `node_modules/weapp-vite/dist/docs/index.md`
- [weapp-vite](https://vite.weapp.dev/)
- [wevu](https://vite.weapp.dev/wevu/)
- 项目从 ice breaker 维护的 weapp-vite Wevu 模板初始化。 [上游项目](https://github.com/weapp-vite/weapp-vite)
