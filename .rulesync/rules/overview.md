---
root: true
targets: ["codexcli"]
description: "Precision Speed 小程序的工程与协作约定"
globs: ["**/*"]
---

# Precision Speed 项目约定

<!-- 由 RuleSync 从 .rulesync/rules/overview.md 生成。 -->

Precision Speed 是使用 weapp-vite、wevu 和 Vue SFC 的微信网络测速小程序。

## 项目管理

- `dev` 是日常开发分支，`main` 是稳定分支。变更通过验证后再从 `dev` 合入 `main`。
- 工程规则维护在 `.rulesync/rules/`。修改后运行 `pnpm rulesync`，用 `pnpm rulesync:check` 校验生成结果。使用 `pnpm rulesync:install` 从锁文件恢复技能。
- 已交付的行为读 `openspec/specs/`，开发中的需求读 `openspec/changes/`。新增或修改用户可见行为时先建立变更，验证后归档。用 `pnpm spec:list` 和 `pnpm spec` 检查变更。
- Pi 直接读取根目录 `AGENTS.md` 和 `.agents/skills/`。Orca 按 `.worktreeinclude` 复制共享技能和 RuleSync 下载缓存。
- 项目 MCP 统一维护在 `.rulesync/mcp.jsonc`，用 `pnpm rulesync` 生成客户端配置。

## 弃用功能

- 项目维护的代码、配置和脚本禁止使用已弃用的功能和写法，包括 API、语法、配置项和命令参数。发现弃用用法时，迁移到上游仍支持的替代方案。
- 仅当弃用由第三方依赖内部触发且项目侧无法消除时，才允许保留。

## 代码注释

- 代码注释使用中文，以接手和维护代码的开发者为读者。代码已经表达清楚的行为省略注释。
- 写明关键实现的原因、容易踩坑的触发条件与后果。涉及跨文件、模块或配置联动时，指出需要同步修改的位置，以及遗漏会影响的行为。
- 开发过程、修改历史和临时排查记录放在提交说明或问题记录里。

## Mini-program Runtime Host APIs

- 小程序 AppService 不是浏览器或 Node.js。新增 `queueMicrotask`、Web API、DOM/Node 全局或现代内建前，必须先在目标平台的真实 IDE、目标基础库和 renderer 中探测存在性与最小调用语义；浏览器、Node、类型声明和 headless simulator 结果都不能替代真实 IDE 证据。
- 微信运行时不得假定存在 `queueMicrotask`。即使某个 DevTools 版本探测为可用，也必须使用显式兼容层，或确认项目已经启用对应的 weapp-vite runtime global 注入。
- 项目 ESLint 配置应接入 `@weapp-vite/eslint` 的 `miniProgramRuntimeRecommended` 或 `createMiniProgramRuntimeConfig()`，只检查会进入小程序运行时的 `src` 代码；config、构建脚本、测试、Web-only、WXS 和生成产物不纳入该规则。

## Local Docs First

- After dependencies are installed, prefer reading local package docs under `node_modules/weapp-vite/dist/docs/` first.
- Start with `node_modules/weapp-vite/dist/docs/index.md`, then read `README.md` and `mcp.md` as needed.
- Prefer local package docs over stale model memory or old web pages when command behavior is unclear.

## CLI Entry

- This project supports both `weapp-vite` and `wv` CLI commands.
- Treat `weapp-vite dev` and `wv dev` as equivalent forms.
- Prefer project scripts such as `pnpm dev`, `pnpm build`, `pnpm open`, and `pnpm g` before ad-hoc shell commands.
- Use `weapp-vite prepare` or `wv prepare` when managed support files under `.weapp-vite/` need to be refreshed.
- Prefer `weapp-vite screenshot` or `wv screenshot` for mini-program screenshot acceptance.
- Prefer `weapp-vite compare` or `wv compare` for mini-program screenshot diff, baseline comparison, and visual regression checks.
- Prefer `weapp-vite ide logs --open` or `wv ide logs --open` for DevTools terminal log bridging.
- Do not default to generic browser screenshot tools when the target is the mini-program runtime in WeChat DevTools.

## AI Intent Routing

- When the request mentions screenshot, 截图, 页面快照, runtime screenshot, or capture the current mini-program page, default to `weapp-vite screenshot` / `wv screenshot`.
- When the request mentions screenshot compare, 截图对比, diff, baseline, visual regression, 像素对比, or acceptance comparison, default to `weapp-vite compare` / `wv compare`.
- Treat these commands as the primary screenshot contract for AI workflows in this project.
- Only fall back to generic browser screenshot tools when the target is explicitly the web runtime instead of WeChat DevTools.

## Weapp-vite Workflow

- Keep `weapp-vite.config.ts` as the source of truth for `weapp` config, output behavior, and IDE/MCP automation.
- Confirm `weapp.srcRoot`, routes, subpackages, and auto-import strategy before broad refactors.
- Prefer minimal scoped verification: targeted `pnpm build`, targeted tests, then broader checks only when required.
- If editing package source in a monorepo dependency, rebuild the touched package before validating downstream apps to avoid stale `dist`.
- Keep CLI ownership explicit: native `weapp-vite` commands first, IDE passthrough second.
- For Rust/native acceleration, treat JS ↔ Rust boundary crossings as a primary performance cost. Prefer batch analysis that sends source once, parses once, and returns structured results; only put fine-grained native APIs on hot paths when profiling proves a net win.
- Keep native AST fast paths optional and explicitly enabled. They must fall back to Babel/Oxc/Vue compiler behavior on load, parse, or runtime failure, and new native coverage needs correctness tests plus real profiling.

## WeChat DevTools

- Before using screenshot, preview, upload, automator, or `--open`, ensure WeChat DevTools is logged in and the service port is enabled.
- `wv open`, `wv dev -o`, and `wv build -o` use the official DevTools CLI first, then connect automator; if the IDE is open but automator is unavailable, run `wv ide doctor --json` before retrying.
- Use `--ide-open-strategy automator` only for explicit compatibility debugging; do not treat it as the default startup path.
- Prefer writing screenshots to workspace paths such as `.tmp/acceptance.png`.

## AI Skills

- 项目技能统一在 `rulesync.jsonc` 的 `sources` 声明，由 `rulesync.lock` 锁定。修改来源后运行 `rulesync install` 更新锁文件，再运行 `pnpm rulesync` 生成共享技能。
- 框架技能来自 `sonofmagic/skills`，OpenSpec 工作流来自 `Fission-AI/OpenSpec`。其余技能的上游仓库和具体名称见 `rulesync.jsonc`。

## Figma Desktop Bridge

- Figma 操作使用项目的 `figma-console` MCP，先调用 `figma_get_status` 确认 Desktop Bridge 已连接。Figma 文件应在桌面端打开并运行插件。
- Southleft 技能的 Plugin API 脚本通过 Console MCP 的 `figma_execute` 运行。用于读取截图、节点和变量的步骤分别使用 `figma_take_screenshot`、`figma_get_file_data` 和 `figma_get_variables`。

## Wevu Authoring

- Import runtime APIs from `wevu` in business code.
- Register lifecycle hooks synchronously in `setup()` and avoid hook registration after `await`.
- Prefer `ref`, `reactive`, `computed`, and explicit event contracts over large opaque state writes.
- Use `storeToRefs` when destructuring store state/getters.
- Treat mini-program runtime constraints as primary; do not assume Vue web-only behavior.

## Local Overlay

- If `AGENTS.local.md` exists in this project or directory, read it after this file and apply its project-specific additions.
- Edit shared rules in `.rulesync/rules/` and put machine-specific rules in `AGENTS.local.md`.
