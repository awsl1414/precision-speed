# Tasks

## 1. 下行读数口径统一

- [x] 1.1 `measurement-adapter.ts` 的下行窗口起点改为本方向 `startedAt`，删除 `firstAt` 这条独立时间轴；`windowStart()` 不再是 `firstAt ?? startedAt`。验证：`tests/speed-test-measurement/adapter.test.ts` 新增用例——分块回调与段完成回调两条路径下，同一字节/耗时输入得到同一读数。
- [x] 1.2 节点路径与直链路径在段完成（`success`）后各补一次 `limits.onProgress(received(), at - windowStart())`，与既有分块上报共用同一 `received()` 与窗口。验证：`tests/speed-test-measurement/live-progress.test.ts` 新增用例——宿主不注册 `onChunkReceived` 时仍收到进度上报，且 `bytes` 单调不减。
- [x] 1.3 回归既有分段语义：`success` 结算只用已完整返回的段、到点用窗口内已收字节、`settle` 系列分支的终点取末个有效事件时间。验证：`node --test tests/speed-test-measurement/`，既有 `download 节点不依赖 onChunkReceived` 用例保持通过。
- [x] 1.4 更新 `src/features/speed-test/CANDIDATE-CORE.md` 与 `src/platform/speed-test/README.md` 里关于实时读数与窗口的表述。验证：文档不再出现「窗口起点取首块时刻」这类与实现相反的描述。

## 2. 登录提示由触发页消费

- [x] 2.1 `src/pages/community/index.vue` 接入 `useCommunityLoginPrompt` 与 `IdentityLogin`，与 `detail` / `topic` / `mine` / `compose` 同构；`syncTabBar` 把提示出现纳入同一判断。验证：`tests/community-client/` 或页面级用例断言列表页在未登录点发帖时渲染登录弹层。
- [x] 2.2 在 `use-community-login-prompt.ts` 的 `dispose` 里补「卸载时清除本页触发的提示」，五处消费方行为一致。验证：新增用例断言卸载后 `identity` 快照的 `prompt` 被清空，且不影响「登录完成后返回原页继续原动作」的路径（既有 gate 用例仍通过）。
- [x] 2.3 核对全部 `guardOperation` 调用点都有对应消费方（`community.browse` / `viewPost` 除外）。验证：`rg -n "guardOperation" src` 的每个调用点所在页面都能在 `rg -n "useCommunityLoginPrompt" src` 里找到。

## 3. 成绩溯源持久化

- [x] 3.1 `src/features/history/index.ts`：`V1LocalRecord` 增加可选溯源字段（私存 `resultId`、`comparisonKey`、`retainedUntilMs`、私存 `resultRevision`、原始 `summary`、取得它的作用域标识），`parseResult` 严格校验并保留。验证：`tests/history/` 新增用例——带溯源与不带溯源两条记录都能往返读出。
- [x] 3.2 本机历史新增「按记录 id 附加溯源」写口，沿用一次替换整份快照的写入语义；id 不存在或已删除时返回明确结果。验证：`tests/history/` 用例断言附加后重新读出可见，写入失败时原快照不变。
- [x] 3.3 `composeV1SpeedTest` 在 `dispatch()` 完成后读取 `report.status()`，`confirmed` 时把回执与作用域交给 3.2 的写口；非 `confirmed` 不写。验证：`tests/speed-test-home/reporting-dispatch.test.ts` 新增用例——成功保存后本机记录带上溯源；`disabled`、失败、超时三条路径不写。

## 4. 比较资格与公开入口

- [x] 4.1 `hub-trusted.ts` 的 `readEvidence` 改为读本机记录上的溯源：校验作用域匹配、保留截止未过、`summary.completedAtMs` 与记录完成时刻一致；通过则返回 `{ summary, attribution: { status: 'saved', comparisonKey, retainedUntilMs } }`。验证：`tests/ranking-client/` 用例覆盖「有溯源可比较」「无溯源」「保留期已过」「作用域不匹配」四种。
- [x] 4.2 `anonymous-comparison.ts` 与 `state-copy.ts`：区分「缺少溯源（引导重新测速）」与「凭证失效」两种文案，二者都收敛为 `measure` 动作且不发请求。验证：`tests/ranking-client/rendered-ranking.test.ts` 断言两种状态各自的文案与动作。
- [x] 4.3 `v1-view.ts` 按溯源事实设置 `resultFeedback.canOpenPublicPreview` 与 `publicationAction`；首页 `src/pages/index/index.vue` 处理 `open-public-preview` 并跳转历史详情。验证：`tests/speed-test-home/` 用例断言保存成功后按钮出现、未保存时不出现；页面级用例断言事件跳转到 `history/pages/detail?resultId=`。

## 5. 文档与真机验收

- [x] 5.1 更新 `docs/product/precision-speed.md`（结果页公开入口、我的对比资格来源、未保存到远端的说法）与 `src/features/{history,ranking}/README.md`。验证：文档中不再出现「比较需要同部署原轮次登记，当前装配没有来源」这类已失效说明。
- [x] 5.2 真机复验读数。2026-12-07 00:36–00:41 四轮抓包（`.tmp/mitm/flows.jsonl`）：第 3 轮 11 段共 318.2 MB / 10 秒，Hub 收到 `downloadBps: 238276752`；第 4 轮 `251773186`。链路实测 ≈255 Mbps，提交值自洽，847 Mbps 未复现。
- [x] 5.3 真机复验两条链路。同一轮抓包：`PUT /me/results/...` → `GET` 回执 `eligible: true` → `PUT .../publication` → `state: published` → `GET /leaderboard` 首条即该成绩；`precision_speed_public_results` 对应行存在。社区登录弹层已由工位在 `b485c66`/`c73d6fa` 修入并在列表页验证。
- [x] 5.4 `pnpm lint`（0 error，10 条既有 warning）、`pnpm typecheck`、`pnpm spec`、`node --test tests/`（662 项，617 pass，45 skipped，0 fail）全绿。

## Workflow follow-up

- 真机验收通过后按项目流程合入 `dev`，再归档本变更（`openspec archive`）。
