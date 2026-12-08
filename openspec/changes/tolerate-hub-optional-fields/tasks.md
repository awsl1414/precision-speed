# Tasks

## 1. 契约守卫

- [x] 1.1 在 `hub-r7-contract.ts` 新增 `responseShape`（只校验登记字段），`shape` 保持严格白名单语义并补注释说明两者分工。 [契约](../../../src/features/community/hub-r7-contract.ts)
- [x] 1.2 社区 R7 的读取、回执与错误信封改用 `responseShape`；客户端请求体守卫（`hub-r7-actions.ts`）保持 `shape`。 [响应解码](../../../src/features/community/hub-r7-response.ts) · [写请求守卫](../../../src/features/community/hub-r7-actions.ts)
- [x] 1.3 作者下架详情保留严格五字段裁剪（`authorTakenDown`），作者列表行改用 `responseShape`。

## 2. 附件投影

- [x] 2.1 `postSummary` 与 `postDetail` 登记可选 `attachment`，形状为 `{source:'userShare', downloadBps, uploadBps, latencyMs}`，读数为非负安全整数。 [守卫](../../../src/features/community/hub-r7-contract.ts)
- [x] 2.2 `hub-read.ts` 的 `toSummary` 把 `attachment` 投影进页面 DTO（概要与详情同形，缺省不补造），`contracts.ts` 的 `PostSummary` 声明该字段。 [读取投影](../../../src/features/community/hub-read.ts) · [页面 DTO](../../../src/features/community/contracts.ts)
- [x] 2.3 附件判据收敛为一份：`community/index.ts` 的 `isPostScoreAttachment` 引用 `scoreAttachment`，作者详情不再使用另一套松紧。

## 3. 回归

- [x] 3.1 新增字段策略用例：附件快照严格校验（缺字段、多字段、旧来源、类型错、负数、小数）、未知字段放行、已登记字段违约仍拒、投影层丢弃未知字段、错误信封与回执容错、下架投影仍严格。 [用例](../../../tests/community-hub-r7/contract-tolerance.test.ts)
- [x] 3.2 用生产实测形状走真实客户端路径：带附件条目与无附件条目同页可解析，未知字段不再让整页失败，附件多键仍拒。 [用例](../../../tests/community-hub-r7/client.test.ts)
- [x] 3.3 话题页复用同一批守卫的回归同步：未登记字段放行，附件形状仍严格。 [用例](../../../tests/community-hashtags/hub-topic-client.test.ts)
- [x] 3.4 仓库检查：`pnpm typecheck`、`node --test tests/`、`pnpm spec`、定向 `eslint`。

## 4. 同类问题与交接

- [x] 4.1 清点其它仍在用严格白名单的社区响应（话题搜索外层、举报、作者视图、媒体槽位），判断与取舍写入 `design.md`，本次不改。
- [x] 4.2 记录作者侧附件投影缺口（`community-author/hub-read.ts` 未把 `attachment` 带进 `AuthorPostDetail`，作者页附件区块读不到值），留给独立工位。
