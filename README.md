# Precision Speed · 微信网络测速小程序

Precision Speed 是一个微信网络测速小程序，提供下载、上传和延迟测量，本机测速历史，当前网络信息，公开排行，社区讨论与配图，以及内容广告。

项目使用 `weapp-vite`、`wevu` 和 Vue SFC。测速、历史、身份、排行、社区和广告的主要流程已接入开发版。开发版可通过 Hub 选择测速节点，测速流量由设备直连节点，Hub 模式默认关闭。发布前须取得节点运营方许可，并按[微信测速发布与真机验收](src/platform/speed-test/README.md)及[测速行为规格](openspec/specs/network-speed-test/spec.md)对至少两个符合条件的节点完成微信真机签收。

首版功能、字段和流程图统一见[精准测速产品文档](docs/product/precision-speed.md)。界面与交互见 [Figma 正式设计](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-2749)。

## 预览

| 测速 | 测速进行中 |
| --- | --- |
| ![测速首页：开始测速](docs/images/首页.png) | ![本次测速：正在测上传](docs/images/首页-测速中.png) |

| 排行 | 社区 | 说明 |
| --- | --- | --- |
| ![公开排行与近期测速记录](docs/images/排行.png) | ![社区帖子列表](docs/images/社区.png) | ![说明页的常见问题](docs/images/说明.png) |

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

`project.private.config.json` 的 `watchOptions.ignore` 和 `setting.ignoreDevUnusedFiles` 都只影响本机预览、真机调试和模拟器，不影响上传。若 `ignore` 用 `!(about|community|ranking|speed…)` 这类只放行 tabBar 图标的写法，预览包里会只剩这 8 张图：真机表现为页面图片全白、只剩文本和用 CSS `mask` 内联的图标，而 IDE 本地可能仍显示正常。图片异常时先删掉该 `ignore` 项再真机复验，不要改 `project.config.json` 的 `packOptions` 兜底。

| 命令 | 用途 |
| --- | --- |
| `pnpm build` | 构建微信小程序 |
| `pnpm typecheck` | 检查小程序类型 |
| `pnpm lint` | 检查代码风格 |
| `pnpm stylelint` | 检查样式文件，加 `:fix` 自动修复 |
| `pnpm test` | 运行 `tests/` 下的全部 Node 测试 |
| `pnpm dev:web` / `pnpm build:web` | Web 预览与构建 |

### 社区开关

社区总开关是 `src/platform/wechat/community-env.ts` 的 `communityEnabled` 常量，默认 `true`。关闭：改成 `false`，重新 `pnpm build` 并发布；Hub 仓同值 `PS_COMMUNITY_ENABLED=false`。底栏列表、`app.json` 的 `tabBar.list` 和说明页的举报入口都从这个常量取值，不另写一份。

为什么不用环境变量：`app.json` 的 `tabBar.list` 是静态配置，weapp-vite 为了生成它会在 Node 里求值 `app.vue` 的 `defineAppJson` 宏，那次求值读不到 `import.meta.env`，也不继承 Vite 的 `define`。用 `VITE_*` 会让 `app.json` 和运行期底栏给出两个答案；源码常量走普通 import 链，两边始终一致。用户可见行为见[产品文档的社区开关](docs/product/precision-speed.md#社区开关)。

## 代码目录

| 路径 | 职责 |
| --- | --- |
| `src/app.vue`、`src/pages/` | 小程序入口和主包页面。保留 weapp-vite 自动路由，默认入口为 `pages/index/index`。 |
| `src/history/pages/`、`src/community/pages/`、`src/moderation/pages/` | 分包页面，分包根由 `weapp-subpackages.ts` 声明，不在 `src/pages/` 下。 |
| `src/features/` | 测速、历史、网络信息、排行、社区、身份、广告的客户端状态和业务规则。 |
| `src/components/`、`src/styles/` | 跨页面复用的组件、样式和设计变量。功能专用组件留在对应模块。 |
| `src/platform/` | 微信 API、Hub 端口与契约（`src/platform/hub/*`）、测速节点接入适配。 |

页面结构与 Hub 业务边界见[小程序配套技术设计](openspec/changes/archive/2026-12-07-add-mini-program-experience/design.md)（其中的[旧云业务决策](openspec/changes/archive/2026-12-07-add-mini-program-experience/cloud-delivery.md)仅记录历史），现行后端约定见[项目规则](.rulesync/rules/overview.md)。测速模块与接入边界见[单轮测速技术设计](openspec/changes/archive/2026-12-07-add-network-speed-test/design.md)及其[测速节点调研](openspec/changes/archive/2026-12-07-add-network-speed-test/research.md)。两者均已归档，现行行为以 `openspec/specs/` 为准。

## 项目规则与规格

项目命令使用 PATH 中的 RuleSync 和 OpenSpec CLI。

- 修改 `.rulesync/rules/` 后，运行 `pnpm rulesync` 生成 `AGENTS.md` 和 Claude Code 的规则入口。`pnpm rulesync:check` 检查配置和生成结果。 [项目规则源文件](.rulesync/rules/overview.md)
- `docs/` 放开发者指南、项目产品文档和产品文案。规划、迭代、技术设计、任务和验收使用 OpenSpec。用 `pnpm spec:list` 查看进行中的变更，用 `pnpm spec` 校验。实施并验证后归档变更，并同步行为规格至 `openspec/specs/`。
- 所有项目技能在 `rulesync.jsonc` 的 `sources` 声明，`rulesync.lock` 固定上游提交和内容哈希。运行 `pnpm rulesync:install` 从锁文件恢复技能。Pi 和 Codex 共用 `.agents/skills/`，Claude Code 从 `.claude/skills/` 加载。 [技能来源](rulesync.jsonc) · [Pi 技能文档](https://docs.pi.dev/latest/skills)
- Orca 从主工作树按 `.worktreeinclude` 将共享技能和 RuleSync 下载缓存复制到新 worktree。 [同步清单](.worktreeinclude) · [Orca worktree 文档](https://orca.dev/docs/model/worktrees)

## 项目调试工具

现场排障入口见[排障指南](docs/troubleshooting.md)：诊断开关、`[network]` / `[history]` / `[media]` 输出与责任层判定。

MCP 源配置在 `.rulesync/mcp.jsonc`。`pnpm rulesync` 为 Codex、Claude Code 和 Pi 生成项目级配置。先安装项目依赖，再重启客户端加载 MCP。 [MCP 源配置](.rulesync/mcp.jsonc)

- `weapp-vite` 用于检查小程序项目、构建产物和微信开发者工具。需要操作 IDE 的工具依赖已登录的微信开发者工具和已启用的服务端口。
- `vue-devtools` 随 `pnpm dev:web` 启动的 Vite DevTools 工作，仅发现当前工作树的开发服务。Vue 组件树依赖标准 Vue 应用实例，当前小程序 Web 预览的页面由 Wevu 运行时挂载。 [Vue DevTools 文档](https://devtools.vuejs.org/guide/agents)
- `better-icons` 用于从 Iconify 搜索并获取图标。项目同时提供 `better-icons` 技能和 MCP，终端中可运行 `npx -y better-icons@latest search download --prefix lucide`。 [Better Icons](https://github.com/better-auth/better-icons)
- `figma-console` 供本机协调者和 Orca worker 共用，见下方启动说明。 [Figma Console MCP](https://github.com/southleft/figma-console-mcp) · [Southleft 技能](https://github.com/southleft/figma-console-mcp-skills)

微信开发者工具冷启动修复随 `pnpm install` 应用。macOS 使用官方 `cli auto` 建立 WebSocket，按 CLI 返回的实际端口连接，并等待 AppService 就绪后登记会话。等待监听和校验服务进程各有独立的时限。使用相同依赖版本的其他项目可复用 `patchedDependencies` 声明的三个补丁。 [pnpm 配置](pnpm-workspace.yaml)

Arch 的 `wechat-devtools-linux` 软件包使用 `/usr/bin/wechat-devtools-cli` 启动 `/opt/wechat-devtools-linux` 中的应用。安装项目依赖后，已有的 CLI 配置无需修改。用 `pnpm wv ide devtools list --json` 确认系统入口返回实际应用路径、版本和渠道；此命令不会启动 IDE。Linux 下连接 IDE 需要安装 `lsof`，以校验监听端口的进程归属。用 `node --test tests/wechat-devtools-installation.test.mjs` 运行回归测试（监听进程归属用例也需要 `lsof`）。

### 本机 Figma MCP

1. 安装项目依赖并运行 `pnpm rulesync`。升级前用旧版 `pnpm figma:stop` 停旧后台，在原终端按 `Ctrl+C` 停旧前台，或正常退出运行旧 stdio 实例的客户端。新版不会接管旧实例；回退前先用新版 `pnpm figma:stop` 停新版实例。
2. 需要派发 Figma 任务时运行 `pnpm figma:start`，无需保留终端，也不设置登录自启动。`localhost:9223` 供 Desktop Bridge 插件连接；`http://127.0.0.1:9300/mcp` 供同机客户端连接。协调者与 worker 共用一个实例，worker 不单独启动。
3. 在 Figma Desktop 打开设计文件并运行 Desktop Bridge。任一项目终端均可运行 `pnpm figma:status`，查看服务的起停阶段、前后台模式，以及 Desktop Bridge 是否连通；探针通过时显示当前文件。重新加载客户端的 MCP 配置（Pi 可用 `/reload`，其他客户端可重启）。在协调者和 worker 分别调用 `figma_get_status({ probe: true })`，确认探针成功且文件是 `precision-speed`（文件键 `h5kEfXMxmHn6mYVNgOKEPl`）。
4. 任务结束后，从任一项目终端运行 `pnpm figma:stop`；它可正常停止新版前台或后台实例，只有三个端口均空闲才报告成功。重复运行也可以。后台日志在 `~/.precision-speed/figma-mcp/service.log`，排障可用 `pnpm figma:serve` 在前台查看日志，仍可按 `Ctrl+C` 正常退出。`9301` 仅供本机管理命令使用。

`9300` 是本机 MCP 客户端入口，不是 Figma 官方 API。启动脚本清空继承的 `FIGMA_ACCESS_TOKEN`，因此不会用 REST Token 回退；桌面桥未连接时先恢复插件，不配置官方 API 作为替代。

`pnpm figma:start` 会复用已验证的共享服务。端口归属不明时，按输出中的本机查询提示确认占用，从对应终端或客户端正常退出；不要终止不明进程。工具未出现时，先用 Pi 的 `/mcp` 查看 HTTP 连接；工具可用但探针失败时，再检查桌面插件及当前文件。端点仅监听本机，不供远端 worker 使用；默认无认证，同一台机器上的其他进程也可访问，只在信任的开发机上运行。

升级 `figma-console-mcp` 时，核对 `scripts/figma-mcp-upstream.mjs` 的锁定版本与入口适配，并重跑 `node --test tests/figma-mcp/*.test.mjs`，确认没有自动换端口和清理外部进程行为，同时验证固定端口就绪和释放。

## 技术文档

- 本地文档入口 `node_modules/weapp-vite/dist/docs/index.md`
- [weapp-vite](https://vite.weapp.dev/)
- [wevu](https://vite.weapp.dev/wevu/)
- 项目从 ice breaker 维护的 weapp-vite Wevu 模板初始化。 [上游项目](https://github.com/weapp-vite/weapp-vite)
