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
- 新增或修改用户可见行为时，先建立 OpenSpec 变更，在规格增量中定义目标行为和验收场景，实施并验证后归档。用 `pnpm spec:list` 和 `pnpm spec` 检查变更。
- Pi 直接读取根目录 `AGENTS.md` 和 `.agents/skills/`。Orca 按 `.worktreeinclude` 复制共享技能和 RuleSync 下载缓存。
- 项目 MCP 统一维护在 `.rulesync/mcp.jsonc`，用 `pnpm rulesync` 生成客户端配置。

## 用户输入理解与表达

- 这条约定适用于每一条用户输入，包括问题、指令、偏好、补充、纠正、反馈和原始材料。结合前文、当前任务、已有决定和仓库事实，判断它表达的意图、提供的信息及对当前工作的影响。明确的纠正覆盖与之冲突的旧理解，其余仍适用的上下文继续沿用。
- 根据输入的用途组织表达。回答问题时着眼于用户想解决的事情。执行任务时提炼目标、约束、行动和可验证的交付结果。处理用户提供的材料时提取相关事实并标明待验证的假设。引用原话、命令、标识符或数据时，保留需要精确传递的内容。
- 将长期约定写成脱离对话也能执行的指令。说明适用场景、应采取的动作和检查方式。有例外时写明触发条件，保留用户原有的约束强度和优先级，避免在改写时扩大范围或增加限制。
- 可逆的实现细节根据上下文决定，说明会影响交付结果的假设。不同理解会实质改变目标、范围或关键约束时，先确认有分歧的部分。

## 模块化与可维护性

- 新增功能时，先确定负责的业务模块及其变化边界。模块拥有自己的状态和实现，通过明确的函数、类型或事件对外协作。跨模块依赖保持单向，调用方只使用公开接口。
- 测速功能中，页面负责展示和接收交互，测速模块管理测量阶段、计算和取消，平台适配封装微信 API 与网络请求。用固定输入和预期输出独立校验测速计算，平台联动通过对应宿主验证。
- 扩展现有功能时，优先把改动收敛在负责模块。确有共同职责时再提取共享逻辑。交付前核对依赖方向、受影响的调用方和可局部验证的行为。

## 缺陷诊断与根因修复

- **先看全链路，再定位局部。** 以适用规格和正常用户路径界定预期与实际，核对复现条件、运行环境和构建版本。沿相关模块的状态、数据与依赖边界追踪问题，明确影响范围；整体分析用于找准责任边界，不作为扩大改动的理由。
- **用证据确认根因，在责任层修复。** 区分可见症状、触发条件、传播过程和导致错误结果的机制。通过可复现用例、日志、状态序列或对照实验验证假设；证据不足时明确尚未确认，不把相关性当成因果。优先做消除已证实原因的最小修复；如果只能临时缓解，说明残留问题，不把症状消失当作根因已修复。
- **用原复现路径验收。** 对照修复前后的结果，覆盖原触发条件以及同一机制影响的正常路径和相邻边界。宿主相关缺陷用确认包含修复的构建在对应宿主复验；无法复验时标明缺口，不用构建成功或替身测试替代实际行为证据。

## 错误处理与诊断

- **先判是否需要排查，再决定加不加观察点。** 判据：这个失败出现时，是否需要用户或运维介入才能解决？需要就必须带上下文并可按开关输出；不需要（清理与释放、已判定可降级的可选能力、重复上报的同一错误）就不加观察点，并在代码里写明为何可以静默。禁止用「没报错」推断「不会失败」，也禁止把静默当成省略理由。
- **错误跨层保留三类上下文。** 跨模块、进程或设备边界时携带「发生了什么（失败类别）、在哪里（接口、模块或阶段）、涉及哪个对象（记录键、地址、轮次）」。不带上下文的单元变体只允许承载无需排查的失败。需要人工介入的失败不得只有一个 `INVALID`、`FAILED` 之类的结论码。
- **宿主回执在适配层不降级。** 包装微信回调式 API 用 `src/platform/wechat/host-call.ts` 的 `callHost`，区分「能力不存在 / 调用失败 / 返回空值 / 成功」四态，不在包装处塌成 `null`。调用失败逐字保留宿主 `errMsg`，不加工、不截断、不换成自定义文案；是否展示、展示成什么由调用方决定。新增或改造的包装要为每种可达状态留用例。
- **批量读取按行隔离。** 单行记录损坏只跳过该行并留一条带键与原因的 warn，不把整批判为不可用；同一模块内的读取器采用一致策略，不允许「一个读取器行级隔离、相邻读取器整表失败」的分歧。
- **诊断输出由构建期开关控制，默认关闭。** 现有开关：`VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS`（宿主回执，开发构建默认开启，写 `=0` 关闭）、`VITE_PRECISION_SPEED_PUBLICATION_DIAGNOSTICS`（历史页审阅与确认的 `INVALID` 条件）与 `VITE_PRECISION_SPEED_MEDIA_DIAGNOSTICS`（社区配图写入），后两个只认精确值 `1`。新增诊断点照 `src/platform/wechat/network-diagnostics.ts`、`src/features/history/publication-diagnostics.ts` 与 `src/features/community-media/media-diagnostics.ts` 的写法，通过 `import.meta.env.X === '1'`（默认跟随构建类型时再加 `import.meta.env.DEV`）做静态判断，让构建工具能整体摇掉，正式包不得在用户设备上留调试输出；宿主测试以纯 Node 加载时没有 `import.meta.env`，先探测再读。
- **诊断要能定位责任层。** 记录至少包含能力名或阶段、失败分类与原始错误文本；只写「失败」而没有位置信息的记录等同于没留线索。定位步骤维护在 `docs/troubleshooting.md` 与对应模块的 `README.md`。

## 后端接入与迁移

- Miniapp Hub 是唯一后端。微信云开发已退出：`wx.cloud`、云函数与云环境标识均已从代码和构建中删除，不得重新引入，也不保留第二条后端路径、双写、代理或回退。
- Hub 只经受信装配接入。`src/platform/wechat/hub-runtime.ts` 是唯一装配入口，页面与业务模块只调用 `src/platform/hub/*` 的稳定接口（会话、成绩、社区）；接线细节、鉴权与错误格式留在该层，页面不直接拼 HTTP、不读环境变量。
- 配置经 `VITE_PRECISION_SPEED_HUB_*` 注入，门控 `VITE_PRECISION_SPEED_HUB_TRUSTED` 不是 `1` 即闭锁：关闭或缺配置时对应路径零请求、零登录，只保留本机能力，不降级到其他后端。
- 新增后端能力时，先定义业务输入、输出和失败语义，再实现 Hub 接入；为同一接口保留契约用例，验证接入方而不只验证 HTTP 形状。

## 文档职责

- `README.md` 提供项目定位、开发入口、常用命令和文档导航。项目协作规则维护在 `.rulesync/rules/`。
- `docs/` 主要维护供人阅读的开发者指南、项目产品文档和产品文案。供用户审阅的产品文档放在 `docs/product/`，按功能汇总关键字段、使用规则、状态和流程图。
- OpenSpec 的行为规格定义功能范围、使用流程、字段、业务规则、可观察结果和验收场景，是实施和验收的唯一依据。Figma 维护界面呈现、具体文案和交互原型。
- AI 助手负责的功能规划、迭代方案、交付任务和验收按 OpenSpec 工作流维护。`openspec/changes/` 收录进行中变更的提案、规格增量、技术设计和任务；整个变更的约定范围与必需验收完成后才归档，将已交付规格同步至 `openspec/specs/`。
- 阶段是可独立验收并交接的一组任务，开工前确定涉及仓库、产物和通过标准。协调者核对证据并完成文档对账后才签收，不以工位回执替代。与 Miniapp Hub 联动时，每阶段核对小程序与 Hub 两仓的 OpenSpec、使用说明和验收证据；另一仓无需变更也要记录依据。见[阶段验收与双仓文档收尾](docs/product/openspec-stage-closeout.md)。
- 实施前以适用的 OpenSpec 规格核对原型和技术设计。需要调整行为时，先更新对应变更的规格增量，再同步受影响的产品文档、流程图和原型。
- 新增或更新文档前，先确定读者、用途和已有的维护入口。每项信息在负责它的文档中维护，其他文档通过链接引用。发现内容冲突时，在对应来源核实并修订，再核对受影响的链接和验收依据。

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

## 测试运行器

- 单元测试统一使用 Node 内置的 `node:test`（`import { test } from 'node:test'`），用 `node --test tests/` 运行。仓库没有安装 `vitest`，改成 `import { it } from 'vitest'` 会让该文件 `ERR_MODULE_NOT_FOUND`，整组用例静默消失而 `pnpm typecheck` 仍通过。
- 自动修复和代码改写工具可能把 `node:test` 换成 `vitest`，评审时核对测试文件的 import 来源，不只看 typecheck 与 build 是否通过。判断用例数是否减少，用 `node --test tests/` 的 `ℹ tests` 总数对比。
- 编译真实产物的测试（`tests/**/rendered-*.test.ts`）必须用 `tests/support/clean-env.ts` 的 `withoutPrecisionEnv()` 包裹编译，不要依赖「环境里没有 `VITE_PRECISION_*`」。本机 `.env.local` 会被 Vite 编译自动加载，闭锁场景会变成联调场景；这些键不在 `process.env` 里，扫描进程环境无效。

## Local Docs First

- After dependencies are installed, prefer reading local package docs under `node_modules/weapp-vite/dist/docs/` first.
- Start with `node_modules/weapp-vite/dist/docs/index.md`, then read `README.md` and `mcp.md` as needed.
- Prefer local package docs over stale model memory or old web pages when command behavior is unclear.

## CLI Entry

- This project supports both `weapp-vite` and `wv` CLI commands.
- Treat `weapp-vite dev` and `wv dev` as equivalent forms.
- Prefer project scripts such as `pnpm dev`, `pnpm build`, `pnpm open`, `pnpm spec`, and `pnpm typecheck` before ad-hoc shell commands.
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

- Figma 操作使用项目的 `figma-console` MCP。同一台机器上的协调者和 worker 共用 `pnpm figma:start` 按需启动的实例，不各自启动 stdio 服务。派发 Figma 工位前确认共享服务可用；工位写入前用 `figma_get_status({ probe: true })` 核对 Desktop Bridge 和目标文件。插件未连接时先恢复连接，不改用 Figma 官方 MCP 或 REST API。见 [本机启动与排障](README.md#本机-figma-mcp)。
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
