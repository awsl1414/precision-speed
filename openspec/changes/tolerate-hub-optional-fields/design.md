# Design

## 选择的策略：区分响应与请求两套字段策略（方案 A 的落地形式）

方案 A（未知字段丢弃而非拒绝）是正确方向，但直接改 `shape()` 的默认语义不安全：同一个 `shape()` 还守着**客户端提交的请求体**（`hub-r7-actions.ts` 的 `firstPost`/`retry`/`revise`/`removePost`/`replyBody`）。那里多一个键说明调用方与契约脱节，必须当场拦下——现有回归用例「非法写形状、旧字段、坏话题项、伪造作者视图均零流量」就是靠它守住的（例如 `{attachment: null}` 必须 `BAD_REQUEST`）。

因此不翻转默认，而是新增一个名字带策略的守卫：

- `shape(required, optional?)`：严格白名单，语义不变。用于客户端提交的请求体。
- `responseShape(required, optional?)`：只校验登记过的字段，未登记字段不参与判定。用于服务端响应。

选择不翻转默认的理由：默认值必须是「猜错时不会悄悄放宽」的那一个。请求体守卫是防止客户端误发，放宽它只会把错误推迟到 Hub 拒绝；响应守卫是防止整页崩溃，收紧它直接变成用户可见故障。两者都按「保守默认」摆放，即严格的是 `shape`，需要容忍的地方显式写 `responseShape`。

## 哪些情况仍然拒绝

- 必填字段缺失：`responseShape` 的 required 循环与 `shape` 完全相同。
- 已登记字段的类型/取值不符：`integer`、`text`、`id`、`category`、`members(...)` 等 guard 原样生效。例如 `replyCount: -1`、`title: ''`、`asOfMs: 1.5`、`nextCursor: 0`。
- 未登记字段不能替代必填字段：`{...summary, excerptV2: '摘要', excerpt: undefined}` 仍然失败（`excerpt` 是自有键但 guard 拒绝 `undefined`）。
- 附件快照：严格白名单（见下）。
- 作者下架详情：严格五字段（见下）。
- 复合判定不变：`postSummary` 的「有图数必须带首图」、`remainingTopicCount` 与 `topics` 的配对、`authorDetail` 各状态的裁剪、`publicMine` 的游客投影，都在 `responseShape` 之上继续生效。

## 未知字段在哪一层被丢弃

- **列表/详情/回复**：`src/features/community/hub-read.ts` 的 `toSummary`/`toDetail`/`toReply` 逐字段构造新对象，页面 DTO（`src/features/community/contracts.ts`）只声明登记字段。未登记字段到不了页面，`contract-tolerance.test.ts` 断言 `'pinnedAtMs' in item === false`。
- **错误信封**：`hub-r7-response.ts` 不重建对象，`details.issues` 的未登记字段随原对象透传到 `CommunityFailure.issues`；页面只读 `field`/`reason`/`index`，类型上不暴露未登记键。这是有意的：诊断字段对排障有用，重建反而会丢掉服务端给的定位信息。
- **话题页**（`community-hashtags/hub-topic-contract.ts`）：`post` 先验去掉 `topics`/`remainingTopicCount` 的核心再交给注入的 R7 `postSummary`，返回的是线上对象本身，未登记字段留在对象上但页面只读登记字段。

## 附件快照为什么保留严格白名单

`attachment` 是 Hub 从本人私存成绩裁剪出来的公开快照：只允许来源与三项读数，`resultId`、`roundId`、节点、网络制式、IP 与设备都不得出现（契约第 6 节，`src/features/community/score-report.ts` 的注释）。这里多一个键就是隐私泄露，属于「客户端误读」的真实风险，所以用严格 `shape`；判据只有一份，放在 `hub-r7-contract.ts` 的 `scoreAttachment`，`community/index.ts` 的 `isPostScoreAttachment` 引用它，公开列表、公开详情与作者详情不再各写一套松紧不同的规则。

读数取 `integer`（非负安全整数，允许 0）：上传被判 0、局域网延迟 0 都是真实读数，不该让整条帖子判违约。旧实现在 `isPostScoreAttachment` 里要求两个速率 `> 0`、延迟 `<= 30000`，会把合法的慢网读数判成违约，本次一并收敛。

## 对其它 R7 响应是否一致

一致，按「谁产生的数据用谁的策略」划分：

| 响应                    | 守卫                                                                     | 策略                     |
| ----------------------- | ------------------------------------------------------------------------ | ------------------------ |
| 列表 / 详情 / 回复      | `postSummary`、`postDetail`、`reply`、`page`                             | `responseShape`          |
| 作者列表 / 作者详情内容 | `authorSummary`、`authorContent`                                         | `responseShape`          |
| 作者下架详情            | `authorTakenDown`（内部）                                                | 严格 `shape`（裁剪投影） |
| 写入回执                | `replyReceipt`、`removed`、`publishedSubmission`、`draftStatus`          | `responseShape`          |
| 上下文                  | `context`                                                                | `responseShape`          |
| 错误信封                | `errorBody`、`issueDetails`、`markedReview`、`conflictDetails`           | `responseShape`          |
| 客户端请求体            | `firstPost`、`retry`、`revise`、`removePost`、`replyBody`、`topicChoice` | 严格 `shape` / 专用守卫  |
| 附件快照                | `scoreAttachment`                                                        | 严格 `shape`（隐私裁剪） |

## 同类问题清单（本次不改，见报告）

同一份严格 `shape` 仍守着的其它服务端响应：

- `src/features/community-hashtags/hub-topic-contract.ts`：`topicReference`、`topicCount`、`searchShape`、`topicPage` 的外层结构。话题搜索与话题页自身的顶层字段仍严格，Hub 给 `TopicCount` 或话题页外层加字段会让话题页失败（帖子条目已随 `postSummary` 容忍）。
- `src/features/moderation/hub-client.ts`：举报列表/详情用 `hasFields` 与自有守卫，未登记字段仍判违约。
- `src/features/community-author/contracts.ts`：作者视图用 `hasFields` 严格键集，作者详情加字段会让「我的发帖」失败；同时该模块的 `hub-read.ts` 投影没有把已校验的 `attachment` 带进 `AuthorPostDetail`，作者页的附件区块目前读不到值（本次未改，属另一处投影缺口）。
- `src/features/community-media/hub-media-contract.ts`：媒体槽位与图票按严格键集判定，未登记字段即拒。

## 验收方式

- 单测（`node --test`）：`tests/community-hub-r7/contract-tolerance.test.ts` 锁字段策略与投影丢弃位置；`tests/community-hub-r7/client.test.ts` 用生产实测形状（带附件条目 + 无附件条目 + 未知字段）走真实客户端路径；`tests/community-hashtags/hub-topic-client.test.ts` 锁话题页复用同一策略。
- 仓库检查：`pnpm typecheck`、`node --test tests/`、`pnpm spec`、`eslint src/features/community tests/community-hub-r7 tests/community-hashtags`。
