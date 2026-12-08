# Spec Delta

## Purpose

社区读取投影的字段策略：服务端新增未登记字段时，客户端 SHALL 继续展示已登记的内容；已登记字段的类型、取值与必填 SHALL 保持严格。帖子附件快照的投影与裁剪规则也在本能力内约定。

## ADDED Requirements

### Requirement: 服务端响应可以新增未登记字段

社区读取（列表、详情、回复）、写入回执与错误信封的守卫 SHALL 只校验契约登记过的字段。响应中出现未登记字段时，客户端 MUST NOT 因此判定协议违约，MUST 照常读出已登记字段。

未登记字段 MUST NOT 进入页面消费的 DTO：投影层（`hub-read.ts` 的 `toSummary`/`toDetail`/`toReply`）逐字段拷贝，页面只能读到登记的字段。错误信封不重建对象，`issues` 里的未登记字段随原对象透传，页面只读 `field`/`reason`/`index`。

客户端提交的请求体 MUST 继续使用严格白名单：多一个键说明调用方与契约脱节，MUST 在发出前拒绝。

#### Scenario: 列表条目带未登记字段

- **WHEN** Hub 在帖子概要里多返回一个客户端未登记的字段（例如 `pinnedAtMs`）
- **THEN** 该页仍解析成功，列表显示全部条目
- **AND** 页面 DTO 里没有 `pinnedAtMs`

#### Scenario: 详情、回复与回执带未登记字段

- **WHEN** 帖子详情、回复、回复回执、发布回执或错误信封多出未登记字段
- **THEN** 客户端照常读出已登记字段，不把响应判为 `PROTOCOL`

#### Scenario: 已登记字段违约仍然拒绝

- **WHEN** 必填字段缺失，或已登记字段的类型、取值不符（如 `replyCount` 为负数、`title` 为空、`asOfMs` 为小数）
- **THEN** 该响应判为协议违约，读取失败，MUST NOT 退化成「什么都接受」
- **AND** 未登记字段 MUST NOT 被当作必填字段的替代

#### Scenario: 客户端请求体仍然严格

- **WHEN** 页面准备提交的请求体带契约未声明的字段
- **THEN** 客户端在发出前拒绝（`BAD_REQUEST`），不产生网络请求

### Requirement: 帖子附件快照的投影与校验

公开列表、公开详情与作者详情的帖子 SHALL 接受可选的 `attachment` 快照，形状为 `{source, downloadBps, uploadBps, latencyMs}`：`source` MUST 为 `'userShare'`，三项读数 MUST 为非负安全整数（0 合法）。

`attachment` 是隐私裁剪后的投影，MUST 按严格白名单校验：缺任一读数、多任一键（如 `nodeLabel`、`resultId`）或取值为旧的 `userShared`，MUST 判协议违约。这一条是本能力中唯一保留严格白名单的响应字段。

读取投影 SHALL 把 `attachment` 原样带进页面 DTO（概要与详情同形）；条目没有附件时 MUST 保持缺省，不补造空对象。页面只在详情渲染附件。

#### Scenario: 列表条目带附件快照

- **WHEN** 列表返回的条目带 `{"source":"userShare","downloadBps":295426068,"uploadBps":43968050,"latencyMs":10}`
- **THEN** 该页解析成功，页面 DTO 的 `attachment` 与该快照一致
- **AND** 详情页据此显示「用户分享」的测速记录

#### Scenario: 条目不带附件

- **WHEN** 列表条目没有 `attachment`（宽带套餐分类的实测形状）
- **THEN** 条目照常解析，页面 DTO 不含 `attachment` 键

#### Scenario: 附件快照形状不符

- **WHEN** `attachment` 缺少 `latencyMs`、`downloadBps` 不是数字、读数为负数或小数、`source` 为 `userShared`，或带 `nodeLabel` 等未登记键
- **THEN** 该条目判为协议违约，MUST NOT 按「多给了一点」放行

### Requirement: 下架投影保持严格裁剪

作者「我的发帖」的下架详情 SHALL 只接受 `postId`、`title`、`submittedAtMs`、`revision`、`state` 五个字段。带上正文、图片或附件时 MUST 判协议违约，说明 Hub 的下架裁剪失效。作者列表行 MUST 按服务端响应策略容忍未登记字段。

#### Scenario: 下架详情带正文

- **WHEN** 作者下架详情返回 `body` 或 `attachment`
- **THEN** 该响应判为协议违约，页面不展示下架内容

#### Scenario: 作者列表行带未登记字段

- **WHEN** 作者列表行多出未登记字段
- **THEN** 「我的发帖」列表照常解析
