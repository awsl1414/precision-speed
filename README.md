# Precision Speed · 微信网络测速小程序

Precision Speed 是一个微信网络测速小程序，首版规划包括测速、历史记录、当前网络信息、公开排行和社区讨论。

项目使用 `weapp-vite`、`wevu` 和 Vue SFC。开发版已接入测速、历史、身份、排行和社区的主要流程。测速由用户设备直连第三方节点，正式清单保持为空，等待运营方许可和微信真机签收。 [OpenSpec 验收任务](openspec/changes/) · [测速接入与验收](openspec/changes/add-network-speed-test/transport-decision.md)

正式 AppID 的体验版可按操作说明采集首个节点的小样本和全轮证据。 [微信测速发布与真机验收](src/platform/speed-test/README.md)

首版功能、字段和流程图统一见[精准测速产品文档](docs/product/precision-speed.md)。界面与交互见 [Figma 正式设计](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-2749)。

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

## 代码目录

| 路径 | 职责 |
| --- | --- |
| `src/app.vue`、`src/pages/` | 小程序入口和页面。保留 weapp-vite 自动路由，默认入口为 `pages/index/index`。 |
| `src/features/` | 测速、历史、网络信息、排行、社区、身份、广告的客户端状态和业务规则。 |
| `src/components/`、`src/styles/` | 跨页面复用的组件、样式和设计变量。功能专用组件留在对应模块。 |
| `src/platform/` | 微信 API、云开发客户端和测速节点的接入适配。 |
| `server/modules/`、`server/adapters/` | 云端业务和基础设施适配，位于小程序构建根之外。 |

页面结构与云端业务边界见[小程序配套技术设计](openspec/changes/add-mini-program-experience/design.md)。测速模块与接入边界见[单轮测速技术设计](openspec/changes/add-network-speed-test/design.md)及其[测速节点调研](openspec/changes/add-network-speed-test/research.md)。

## 项目规则与规格

项目命令使用 PATH 中的 RuleSync 和 OpenSpec CLI。

- 修改 `.rulesync/rules/` 后，运行 `pnpm rulesync` 生成 `AGENTS.md` 和 Claude Code 的规则入口。`pnpm rulesync:check` 检查配置和生成结果。 [项目规则源文件](.rulesync/rules/overview.md)
- `docs/` 放开发者指南、项目产品文档和产品文案。规划、迭代、技术设计、任务和验收使用 OpenSpec。目前有[单轮测速变更](openspec/changes/add-network-speed-test/)和[小程序配套功能变更](openspec/changes/add-mini-program-experience/)。用 `pnpm spec:list` 查看变更，用 `pnpm spec` 校验。实施并验证后归档变更，并同步行为规格至 `openspec/specs/`。
- 所有项目技能在 `rulesync.jsonc` 的 `sources` 声明，`rulesync.lock` 固定上游提交和内容哈希。运行 `pnpm rulesync:install` 从锁文件恢复技能。Pi 和 Codex 共用 `.agents/skills/`，Claude Code 从 `.claude/skills/` 加载。 [技能来源](rulesync.jsonc) · [Pi 技能文档](https://docs.pi.dev/latest/skills)
- Orca 从主工作树按 `.worktreeinclude` 将共享技能和 RuleSync 下载缓存复制到新 worktree。 [同步清单](.worktreeinclude) · [Orca worktree 文档](https://orca.dev/docs/model/worktrees)

## 项目调试工具

MCP 源配置在 `.rulesync/mcp.jsonc`。`pnpm rulesync` 为 Codex、Claude Code 和 Pi 生成项目级配置。先安装项目依赖，再重启客户端加载 MCP。 [MCP 源配置](.rulesync/mcp.jsonc)

- `weapp-vite` 用于检查小程序项目、构建产物和微信开发者工具。需要操作 IDE 的工具依赖已登录的微信开发者工具和已启用的服务端口。
- `vue-devtools` 随 `pnpm dev:web` 启动的 Vite DevTools 工作，仅发现当前工作树的开发服务。Vue 组件树依赖标准 Vue 应用实例，当前小程序 Web 预览的页面由 Wevu 运行时挂载。 [Vue DevTools 文档](https://devtools.vuejs.org/guide/agents)
- `better-icons` 用于从 Iconify 搜索并获取图标。项目同时提供 `better-icons` 技能和 MCP，终端中可运行 `npx -y better-icons@latest search download --prefix lucide`。 [Better Icons](https://github.com/better-auth/better-icons)
- `figma-console` 通过本机 Desktop Bridge 连接 Figma，启动配置将 Figma REST Token 置空。在 Figma Desktop 中打开设计文件，运行已配置的 Desktop Bridge，再用 `figma_get_status` 查看连接。项目技能包含可用 Plugin API 执行的设计工作流。 [Figma Console MCP](https://github.com/southleft/figma-console-mcp) · [Southleft 技能](https://github.com/southleft/figma-console-mcp-skills)

微信开发者工具冷启动修复随 `pnpm install` 应用。macOS 使用官方 `cli auto` 建立 WebSocket，按 CLI 返回的实际端口连接，并等待 AppService 就绪后登记会话。等待监听和校验服务进程各有独立的时限。使用相同依赖版本的其他项目可复用 `patchedDependencies` 声明的三个补丁。 [pnpm 配置](pnpm-workspace.yaml)

## 技术文档

- 本地文档入口 `node_modules/weapp-vite/dist/docs/index.md`
- [weapp-vite](https://vite.weapp.dev/)
- [wevu](https://vite.weapp.dev/wevu/)
- 项目从 ice breaker 维护的 weapp-vite Wevu 模板初始化。 [上游项目](https://github.com/weapp-vite/weapp-vite)
