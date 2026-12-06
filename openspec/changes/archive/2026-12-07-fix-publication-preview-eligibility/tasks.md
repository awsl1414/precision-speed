# Tasks

## 1. 取证

- [x] 1.1 取得该 resultId 的真实预览响应：`{"state":"notPublished","publicItem":null,"eligible":false,"expiresAtMs":1797174237834}`，确认命中的是 `preparePublish` 的 `!preview.eligible` 分支，而非 `consume()` 的 `INVALID`（`issued`/`spent` 那条路径）。
- [x] 1.2 用 Hub 集成用例复现：合格、从未公开的成绩预览返回 `eligible:false`，而随后 `PUT /publication` 却能成功，说明材料本来就合格，问题只在 `eligible` 的算法。

## 2. Hub 修复

- [x] 2.1 `publication_preview` 的 `eligible` 改取 `preview.material.is_some()`；`publicItem` 仍取当前已公开事实。
- [x] 2.2 `precision_speed_results_http.rs` 的预览→发布用例补 `eligible`/`publicItem` 断言（修复前失败、修复后通过），并覆盖公开后预览带当前公开项。
- [x] 2.3 同步 OpenAPI 描述与 `finalize-precision-speed-api/contract.md` 3.6 的语义。

## 3. 小程序修复

- [x] 3.1 `readPublicationPreview` 接受 `publicItem: null` 与 `eligible: true` 并存；`publicItem` 非空时仍校验截止一致。
- [x] 3.2 `preparePublish` 去掉 `!preview.publicItem` 条件；`PublishReview` 去掉 `publicItem` 字段。
- [x] 3.3 详情页上榜预览读数改取当前远端成绩摘要，与撤回/删除预览一致。
- [x] 3.4 夹具改为真实响应形状，新增「首次上榜不被挡」用例与「不可发布不签发确认」用例。

## 4. 验证

- [x] 4.1 Hub：`precision_speed_results_http`（28）、`precision_speed_publication_facts`（39）、`precision_speed_publication_snapshot`（38）、`precision_speed_candidate_chain`（39）全绿；`cargo clippy -D warnings`、`cargo fmt --check` 通过。
- [x] 4.2 小程序：`node --test tests/` 647 项 0 失败，`pnpm typecheck`、`pnpm lint`（0 error）、`pnpm spec` 通过。
- [x] 4.3 真实开发库端到端：预览 `eligible:true` → 确认 → `precision_speed_public_results` 从 0 行变 1 行 → 榜单返回该记录 → 公开后预览带 `publicItem`。
- [x] 4.4 真机复验（2026-12-07 00:39:37–00:39:41）。`GET` 回执 `eligible: true`（修复点）；`PUT .../publication` 返回 `state: published`，`publicationId: c45b365e-...`；随后 `GET /leaderboard` 首条即该成绩，`downloadBps: 238276752`。数据库 `precision_speed_public_results` 对应行存在。
- [ ] 4.5 归档本变更时把规格增量同步进 `openspec/specs/`。
