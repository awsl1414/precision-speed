# Proposal

## Why

真机上点「预览并上榜」→ 确认，稳定提示「这次确认未通过预览核对，请重新预览后再确认」（`INVALID`），排行页同时是「暂无公开成绩」「0 条可比公开成绩」。数据库实证：`precision_speed_public_results` **整表 0 行**，即该功能上线以来一次都没成功过。

取证（待查 resultId `d0865f83-f70e-4f98-98ba-9e8ef4c249dc`，已排除过期、缺 `method_revision`、缺 `summary`、缺节点标签、Hub 预览接口 5xx）：

- 修复前 Hub 预览实际响应：
  `{"state":"notPublished","publicItem":null,"eligible":false,"expiresAtMs":1797174237834}`。
- Hub `publication_preview` 把 `eligible` 算成「当前是否已有公开项」（`eligible: public_item.is_some()`），而 `public_item` 取自 `precision_speed_public_results` 的当前已公开事实。从未公开过的成绩必然没有这一行，于是 `eligible` 恒为 `false`。
- 客户端的 `preparePublish` 用 `!preview.eligible` 判 `INVALID`，于是**首次上榜在结构上不可能成功**；表一直空，正是因为第一次公开永远被自己挡住（撤回后再公开同样被挡：撤回行 `publication_id` 为 NULL，同样读不出当前公开项）。

## What Changes

- Hub（`src/miniapps/precision_speed/results/production/mod.rs`）：`eligible` 改取本次预览算出的待公开材料 `preview.material.is_some()`；`publicItem` 仍取当前已公开项（未公开时为空）。语义回到契约本意：`eligible` 是「这次能否公开」，`publicItem` 是「当前已公开的是什么」。
- 小程序契约解析（`src/features/history/hub-results-contract.ts`）：`publicItem: null` 不再与 `eligible: true` 互斥；`publicItem` 为空时按 `eligible` 原值接受。
- 小程序预览流程（`src/features/history/publication.ts`）：`preparePublish` 不再要求 `preview.publicItem`（它此前是「必须有当前公开项才能首次公开」的同一个死结）；`PublishReview` 去掉 `publicItem` 字段。
- 详情页（`src/history/pages/detail.vue`）：上榜预览的读数改取当前远端成绩摘要，与撤回/删除预览一致。要公开的内容本来就是这条记录的摘要（Hub 的 `Material.summary` 就是 `record.summary`）。
- 文档与规格：Hub `openspec/changes/finalize-precision-speed-api/contract.md` 3.6、OpenAPI 描述、`add-mini-program-experience/design.md` 的接口表按新语义改写。

不放宽任何准入判据：`eligible` 仍由 Hub 决定，客户端只消费它。不加兼容分支，不保留旧语义的第二条路径。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `precision-speed-hub-api`：上榜预览的可发布性与公开项是两个独立事实。

## Impact

- Hub：`precision_speed_results_http.rs` 的预览→发布用例补上 `eligible`/`publicItem` 断言（修复前失败、修复后通过）。
- 小程序：`tests/history-hub-results/`、`tests/history-publication/` 的预览夹具改为真实响应形状（`publicItem: null` + `eligible: true`），并新增首次上榜用例。
- 契约字段不变：`{resultId, publicationRevision, state, publicItem, eligible, expiresAtMs}` 一个都没增删，只纠正 `eligible` 的取值来源。
