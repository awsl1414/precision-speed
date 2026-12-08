# Proposal

## Why

社区列表页「全部」和「网络体验」两个分类显示「暂时无法加载帖子」，「宽带套餐」正常。生产接口 `GET /precision-speed/community/posts` 三个分类都返回 HTTP 200 且有数据，差别在条目形状：`宽带套餐` 的条目不带 `attachment`，另外两个分类的首条带 `attachment`。

责任层在客户端契约守卫：`src/features/community/hub-r7-contract.ts` 的 `shape()` 是严格白名单，`postSummary` 只登记了 `publicFields` 加 `mine`/`topics`/`remainingTopicCount`/`imageCount`/`coverImageId`，没有 `attachment`。于是列表里只要有一条带附件，整条 `postSummary` 返回 false，`guard(body)` 失败，`fail('PROTOCOL')`，页面就显示加载失败。后端与网络都正常，是客户端把「服务端多给了一个已设计好的可选字段」判成了协议违约。

同一个设计缺陷还会继续发生：Hub 每次给响应加一个可选字段（分页总数、审核提示、置顶时间等），任何一页都可能整体失败，用户看到的是「暂时无法加载帖子」，而客户端只是不认识这个字段。

## What Changes

- **补齐附件投影。** `postSummary` 与 `postDetail` 登记可选的 `attachment`，形状与 `src/features/community/score-report.ts` 的 `ScoreReportAttachment` 一致：`source` 为 `'userShare'`，`downloadBps`/`uploadBps`/`latencyMs` 为非负安全整数。`hub-read.ts` 的 `toSummary` 把它投影进页面 DTO，详情页既有渲染即可显示。
- **区分「服务端响应」与「客户端请求」的字段策略。** 新增 `responseShape`：服务端响应只校验登记过的字段，未登记字段不参与判定，由投影层逐字段拷贝时丢弃；客户端提交的请求体继续用严格 `shape`，多一个键说明调用方与契约脱节，仍当场拦下。社区 R7 的读取、回执与错误信封全部改用 `responseShape`。
- **保留必须严格的投影。** 附件快照多一个键就是隐私泄露（`nodeLabel`、`resultId` 之类），继续用严格 `shape`；作者「下架」详情仍必须是五字段裁剪投影，带上正文或附件即违约。
- **附件判据收敛成一份。** 公开列表、公开详情与作者详情共用 `hub-r7-contract.ts` 的 `scoreAttachment`，`community/index.ts` 的 `isPostScoreAttachment` 改为引用它，避免同一字段在两处有不同松紧。

## Capabilities

### New Capabilities

- `community-read-contract`：社区读取投影的字段策略——服务端可新增未登记字段而不影响整页读取，已登记字段仍然严格，帖子附件快照的投影与裁剪规则。

### Modified Capabilities

无。

## Impact

只影响 `src/features/community/` 的契约守卫、响应解码与读取投影，以及 `src/features/community-author/contracts.ts` 复用的附件判据。页面、写请求形状、Hub 仓、后端契约与测速链路不变。`src/features/community-hashtags/` 与 `src/features/moderation/` 复用同一批守卫，因此话题页与举报页的读取也按同一策略容忍未知字段；它们自己的守卫仍是严格 `shape`，见 `design.md` 的同类问题清单。
