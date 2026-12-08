# Tasks

## 1. 按钮文字居中统一

- [x] 1.1 在 `src/styles/theme.wxss` 增加共用按钮对齐规则（覆盖原生 `button` 的 `text-align`），让新按钮默认居中。
  - 只写元素级 `button { box-sizing: border-box; text-align: center }`。`box-sizing` 与内边距没有进基线：原生 `button` 的左右 14px 内边距和 `margin: auto` 是若干按钮的尺寸来源（例如 `.ranking-card--empty .ranking-control` 定宽 166 只声明 `margin-top`，靠原生 `margin: auto` 居中），全局覆盖会挪位。垂直方向也没有改成全局 flex：`history-row`、`community-post-card__entry` 这类「按钮内承载整块内容」的按钮依赖块级流，全局 flex 会把两段内容并排。垂直居中由「上下 padding 之和 + 行高 = min-height」或组件自己的 flex 保证。
- [x] 1.2 删除各处零散补偿：`src/features/community/read.wxss` 的 `.community-primary` / `.community-more` 去掉仅用于对齐的 `text-align: center`，改用显式 flex 双向居中；`src/community/pages/compose.vue` 里 `.compose-topics__manage`、`.compose-score__remove`、`.compose-outline-action` 三处 `text-align: center` 一并删除。`width: fit-content` 与 `.community-more` 的 `margin: 8px auto` 没有删。
  - 保留的理由与影响面逐个核对过：它们是「文字按钮按内容定宽、整列居中」的布局，不是对齐补丁。改成通栏会改变这些位置的外观：`community/pages/mine.vue` 的 `.author-action`（卡片内「查看公开帖子」「修改草稿」会铺满卡片）、`community/pages/topic.vue` 的 `.topic-overview__compose`、`pages/community/index.vue` 的 `.community-compose`（81px 定宽并 `margin-left: 6px`）、以及头部三个动作 `.compose-mine` / `.community-mine` / `.author-list-link`（头部容器按内容撑宽，通栏会撑开动作区）。`mine.vue`、`topic.vue`、`pages/community/index.vue` 不在本工位可写路径内，无法在改动后补偿，所以只删掉已被共用规则接管的 `text-align`。删除后视觉不变的依据：这三处本来就是 `display:flex + align-items/justify-content: center`（或已由 `.community-primary` / `.community-more` 的 flex 接手），`text-align` 不再参与排版。
- [x] 1.3 巡检所有 `<button`：`rg -n '<button' src/ | wc -l` → 108。逐个确认命中共用规则或无歧义左对齐：内容行（`history-row`、`history-remote__row`、`moderation-row`、`author-row`、`community-post-card__entry`、`post-images__tile`、`compose-images__tile`）在各自类里显式声明 `text-align: left`（类选择器优先级高于元素选择器），其余文字按钮不再各自补 `text-align`。
- [x] 1.4 用例：`tests/shell/ui-controls.test.ts` 编译真实产物后断言 `app.wxss` 的 `button{...text-align:center}`，以及 `.community-more` / `.community-primary` 规则体里有 `align-items:center`、`justify-content:center` 且不含 `text-align:center`。输出：3 个用例 pass。

## 2. 头部标题与右侧动作

- [x] 2.1 `src/components/AppHeader.vue`：`.app-header__title` 去掉 `overflow-wrap: anywhere`，加 `white-space: nowrap; overflow: hidden; text-overflow: ellipsis`（保留 `flex: 1; min-width: 0`）。
- [x] 2.2 `.app-header__actions` 改为 `flex: none; white-space: nowrap`：动作区不被压缩，按钮文字也不逐字换行。
- [x] 2.3 用例：`tests/shell/ui-controls.test.ts` 断言编译产物里 `.app-header__title` 不含 `overflow-wrap:anywhere`、含 `white-space:nowrap` / `overflow:hidden` / `text-overflow:ellipsis`，`.app-header__actions` 含 `flex:none` 与 `white-space:nowrap`；并断言发帖页产物里标题与 `community-more compose-mine` 动作同屏。
- [ ] 2.4 真机/开发者工具对照发帖页截图复核：本工位没有真机与已登录的开发者工具会话，未做。需协调方在真机上复核「发布帖子」单行、「我的发帖」为常规按钮尺寸。

## 3. 排行撤回按钮右移

- [x] 3.1 `src/pages/ranking/index.vue`：`ranking-row__head` 拆成左侧 `.ranking-row__meta`（时间 + byline + 截止）与右侧 `.ranking-row__actions`（撤回），`display:flex; justify-content: space-between`。
- [x] 3.2 `row.own` 为假时不渲染按钮，右侧容器仍渲染（空占位）；他人行左侧基线不变。
- [x] 3.3 用例：`tests/shell/ui-controls.test.ts` 在编译产物的 wxml 里定位 `ranking-row__meta` → `ranking-row__actions` → `ranking-row__withdraw` 的先后顺序，断言撤回按钮只在右侧分组里；断言 `.ranking-row__head` 为 `space-between`、右侧分组 `flex:none`。

## 4. 公开入口常驻

- [x] 4.1 `src/features/speed-test/home/v1-view.ts` 的 `resultFeedback`：成功态总是 `canOpenPublicPreview: true`；有保存回执时附 `resultId`；`history` 字段只在真的拿到留存结论时出现（未知不算失败）。
- [x] 4.2 `src/features/speed-test/ui/result-feedback.ts`：`resultId` 仍可选，注释写明「缺失即本轮未保存到远端」，不新增字段，避免同一语义两处表达。
- [x] 4.3 `SpeedTestCard.vue`：公开按钮条件改为 `feedback?.canOpenPublicPreview`，`emit('open-public-preview', feedback.resultId)` 的载荷类型改为 `string | undefined`；无 `resultId` 时文案仍为「公开成绩」。
- [x] 4.4 `src/pages/index/index.vue` 的 `openPublicPreview`：走 `features/identity/public-score-entry.ts` 的 `openPublicScoreEntry`——未登录先 `ensureSession('publish-score')`；登录后仍无回执时在结果区下方给出引导（「这轮成绩还没有远端保存回执，暂时无法公开。读数仍在本机测速历史里，可以到「测速历史」公开已保存的成绩。」）；取消/占用停在原地，读数不变；打开预览仍走原有 `history/pages/detail?resultId=` 与预览 → 确认流程。
- [x] 4.5 登录复用 `src/features/identity/`：新增 `use-identity-prompt.ts`（按动作集合订阅提示，社区那份改为它的薄封装）、`sources.ts`（唯一身份实例，闭锁构建回落 `closedIdentity`）、`public-score-entry.ts`（入口取舍，纯函数可测）；页面用 `IdentityLogin` 上屏。`identityDescriptions['publish-score']` 已有「登录后可以公开这条成绩，并管理自己发布的记录。」，未复用社区文案、未新增文案。
- [x] 4.6 用例：`tests/identity/public-score-entry.test.ts` 5 个用例覆盖「已登录有回执→open」「已登录无回执→needs-save」「未登录→先问 publish-score 再 open」「登录后仍无回执→needs-save」「取消/占用/失败原样返回」；`tests/speed-test-home/rendered-start.test.ts` 在编译产物上断言无回执时按钮仍渲染、点击不跳转、不丢读数（闭锁产物没有身份面，点击停在原地并给出统一失败文案）；`tests/speed-test-home/v1-view-feedback.test.ts` 覆盖反馈字段。

## 5. 不展示节点

- [x] 5.1 `SpeedTestCard.vue` 的 `resultMetadata` 去掉 `· ${nodeLabel}`，保留「日期 · 时间 · 网络类型」。
- [x] 5.2 历史列表与详情：核对无节点渲染（`rg -n "nodeLabel" src/history src/features/history` 只命中 `.ts` 数据层与 README），无需改动。
- [x] 5.3 排行记录：无需改动（模板从未渲染节点）。
- [x] 5.4 社区成绩附件：`ScoreAttachmentCard.vue` 已不含节点与网络，无需改动。
- [x] 5.5 数据字段未删：`nodeId` / `nodeLabel` 仍在测量结果、本机历史与 Hub 提交路径；`tests/result-reporting/reporting-port.test.ts` 新增断言 `request.body.summary.nodeId` / `methodId` 等于本轮值。
- [x] 5.6 用例：`tests/shell/ui-controls.test.ts` 断言 `SpeedTestCard`、历史列表与详情、排行、社区附件的编译产物都不含 `nodeLabel` / `nodeId`。`rg -n "nodeLabel" src/ | grep -v '\.ts:'` 在模板文件（`.vue`/`.wxml`）中无命中。

## 6. Figma 同步

- [x] 6.1 `figma_get_status({ probe: true })`：Desktop Bridge 已连接，文件 `h5kEfXMxmHn6mYVNgOKEPl`（precision-speed），页面「精准测速 · 正式设计」。
- [x] 6.2 发帖页头部：原型里头部只有返回 / 标题 / 微信胶囊，**没有右侧动作**（正是真机被挤成方块的那个入口缺失）。已补齐：
  - `60:1319`（「发布帖子」标题）改为定宽 119 + `textTruncation: ENDING`，落在 71–190，标注「标题单行省略」。
  - 13-01 帧新增 `142:74`「我的发帖 · 点击区 44」（76×44，x=198，位于胶囊左侧留 8）。
  - 新增规格帧 `142:77`「13-17 发帖页头部 · 标题单行与右侧动作」：返回 15–59 / 标题 71–190 / 动作 198–274 / 胶囊 282–370，附三条规则说明。
  - 其余发帖帧补齐同一动作：`144:284`（13-02）、`144:287`（13-03）、`144:290`（13-04）、`144:293`（13-05）、`144:296`（13-06）、`144:299`（13-07）、`144:302`（13-08）、`144:305`（13-09）、`144:308`（13-10）、`144:311`（13-11）、`144:314`（13-12）、`144:317`（13-13）、`144:320`（13-14）、`144:323`（13-16）；标题为「发布帖子」的帧同步改为 119 定宽 + 省略。
- [x] 6.3 排行本人记录行：原型原本就把撤回放在行右侧（落点 x=263–339），实现改成一致；原型新增规格帧 `144:152`「11-09 本人记录行 · 撤回在右」：本人行 `144:153`（撤回在右）、他人行 `144:180`（右侧留空、无本人标记），附三条说明。同时清掉原型里的节点展示：`44:56`–`44:59` 改为「用户分享 · 截止 11 月 30 日」，`12:25637` 的「同节点同口径」改为「近 7 天 · 124 条可比公开成绩 · 对比于 18:00」，发帖页测速附件与附件快照的 16 个节点文本改为完成时刻（`60:2150`、`60:2175`、`60:2200`、`60:2225`、`60:2250`、`60:2275`、`60:2300`、`60:2325`、`60:2351`、`60:2376`、`60:2463`、`60:2699`、`60:2480`、`60:2500`、`60:2612`）。
- [x] 6.4 测速结果区：新增规格帧 `144:244`「01-45 结果 · 未保存到远端 · 公开入口常驻」（编号避开已占用的 01-44）：结果卡 `144:245`、「公开成绩 · 成功态常驻」`144:276`、「未保存引导 · 登录后说明缺口」`144:279`，元信息只写「11 月 28 日 17:56 · Wi-Fi」，四条说明写明常驻、先登录、登录后仍无回执的引导与远端流程不变。
- [x] 6.5 节点标识已在上面的交付说明里逐条列出。
- 复核方式：`figma_take_screenshot` / `figma_capture_screenshot` 在本机对任意节点都超时（Desktop Bridge 的 `exportAsync` 30s 无返回，回落 REST 又缺 token）。改为脚本核对：三张新帧的子节点坐标/尺寸/文本已逐个读出并确认不重叠（头部四段 15–59 / 71–190 / 198–274 / 282–370，行宽 350 内撤回 263–339，结果帧自底 632 < 帧高 680），全页 `节点` 文本残留扫描为空。视觉截图需协调方在 Figma 里直接核对帧 id。

## 7. 文档

- [ ] 7.1 更新 `docs/product/precision-speed.md`：属协调方统一修改范围（本工位不可写），未改。
- [x] 7.2 `openspec/changes/refine-ui-controls/specs/precision-speed-interface/spec.md` 已完成实施对账：四条要求的行为与本次实现一致，未发现需要修订的措辞（公开入口常驻、无回执时说明、不展示节点、按钮居中、头部单行、撤回在右）。
- [ ] 7.3 在 `docs/product/precision-speed.md` 声明 Figma 为唯一原型：同 7.1，属协调方范围。

## 自检

- `node --test tests/`：`ℹ tests 670 / pass 625 / fail 0 / skipped 45`（基线 662 / 617 / 45，新增 8 个用例）。
- `pnpm typecheck`：通过（无输出）。
- `pnpm lint`：`0 problems` 级错误、10 warning（与基线一致）。
- `pnpm stylelint`：通过。
- `pnpm build`：通过（主包 756 KB，分包 moderation 41.1 KB / community 166 KB / history 39.7 KB）。
