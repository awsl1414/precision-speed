# C2/F7 话题 Hub 消费候选验证

`PS.COMMUNITY.C2-F7.Apply` · Orca `task_f1ccf8bc54b3`。已交付**未接页面、未注册、未启用**的小程序专属传输和业务确认接缝。仅用离线替身验证前端，不签 F7 双仓联验、正式 2.2 或完整 C2，不批准合入或发布。

本页提到的 `src/platform/wechat/{community-hub,community-hub-wire,community-hub-http,hub-session,hub-session-wire}.ts`、`src/features/community/hub-text-controller.ts`、`src/features/community-author/hub-author-actions.ts` 与 `tests/community-hub/*` 均为候选工位产物，未合入本仓；引用它们只为保存当时的候选证据，不代表仓内存在。

## 固定输入与逐文件恢复

- 初始工位干净；前端 `HEAD` 与 `dev` 前后均为 `fc3b7d77071c1aceab2bb24dc380f8c2d28c29c0`。按主树[双仓收尾](openspec-stage-closeout.md)、`adapt-community-to-miniapp-hub` 活动变更 F7/F8 与第 8 节、Hub `add-precision-speed-community` 3.x 核对。前端基线快照中的 `moreTopics` 和旧 F8 回退示例是历史记录，本候选使用现行 `remainingTopicCount` 及同源待查；未改规格或勾选。
- 唯一前端底稿：`~/orca/workspaces/precision-speed/ps-c2-text-owner`。10 个实现/测试文件按路径 C locale 排序，`shasum -a 256` 原行再散列为 `321e8df4f9050106602c3b9faad095aa96e454f69f188f2450a3ad60ad24da8a`（不含报告及下述 B6）；下述 B6 的会话内核与 wire 两个文件为 `ps-b6-hub-session` 工位产物、未合入本仓，当时散列分别为 `bbfc1c2e1fbd437aefb5298dd8ed05b10bb9d59d3c06c13e05ca7c839f8352c2`（会话内核）和 `0f5fe1e4a04383f7c4d0be15ac795ab10c43a1c3b89d272a12b09b1f860fbcd0`（wire）。逐项复原后 12/12；结束时回读源工位与归档原件，各 12/12，**原件未变化**，B6 在本候选也未改变。不复制源报告、本机配置、构建注册或历史 CloudBase 兼容。
- Hub 基线 `f024ee442cf089d88711bac5c6085c762e6838b8` 的 R7+B2 标准装配候选。只读 `~/.local/state/miniapp-hub/orca-closeout/r7-b2-runtime.Wwf0muyl/`：`candidate.patch` SHA-256 `31ce9c5f015ca16b74b19f96e98537dfa1f08e0838ccaa75592e34c60faddd50`；只从候选 `docs/api/openapi.json` 验 SHA-256 `ce477724cc9d10fc1a6f246c15cc11baa9f55daf8fbe83af841d768cd76a0b64`。OpenAPI 和 10 个话题 Bruno 源文件与归档逐项一致。已有 `bruno-topics.log`/`topics-summary.json`：10/10 请求场景、10 测试断言及 10 响应断言，0 缺失/跳过；这些是已核 Hub 输出，不计作本次前端证据。逐项对照正规化 Café 查询/`exactTopicId`、概要前两项＋余 1、详情全量、编码 `%25` 错误、重复名之后原位置 2 的拒审、末帖删除后零帖直达/搜索消失。工作区 P2 头像擦除路径实际 `408`、预期 `204`，候选不签工作区通过或发布；本轮不启动 Hub、库或原执行工位，不重跑先前 79 请求文字双仓回环。

## 接缝与合同边界

- `src/platform/wechat/community-hub{,-wire,-http}.ts` 用同一 B6 读身份、权威地址、错误映射和读取失效规则接 `searchTopics`、`topicPosts`。公开 GET 无动作头；请求参数分别编码，搜索限 1–20、话题页 1–50。客户端不重新分类或排序搜索结果，不自行实现 Unicode 18.0.0 规范化、预算或公开计数。已知零帖成功与未知/错应用 404 分开；503 保留不可用。游标只以本地不透明句柄暴露，绑定原权威、身份/代次、话题路径、过滤和页长；与普通首页、其他话题、会话隔离。响应不允许旧信封、未装配富内容或无法验证的投影。
- 公共概要/详情的 `topics` 和 `remainingTopicCount` 均必填；概要最多两项，正剩余必须已展示两项、总数不超过五；详情最多五项、保持顺序、剩余为零。客户端只能验证结构和可推得的上限，实际公开关联数和全量对应由 Hub 联验确认。R7-only 缺字段与 `moreTopics` 均拒收，不补默认，也不建两套消费 fallback。更新的是 `tests/community-hub/fixture.ts` 等 **Hub 候选**夹具：无话题改为空数组＋零，旧投影保留为反例，原样证据在 `input/`。
- `src/features/community/hub-text-controller.ts` 用同一确认链复制并冻结外层输入、话题列表及各选项；修订在读取本人版本之前取快照。首提及 `revise` 保留 0–5 个有序、互斥的 `{topicId}`/`{name}`；额外富字段仍拒绝整稿。协调者批准的窄邻接包含 `src/features/community-author/hub-author-actions.ts` 的 `authorRevision` 和对应定向用例：所有被拒文字项要改变，有位置话题问题须明确给替换列表，`[]` 表示移除全部；`authorRemoval` 不变。实际本人详情没有 `topics` 快照字段，因此不根据位置猜原话题或比较等价键。Hub 负责原被拒规范键、已登记 ID 与并发版本的最终判定；409 不自动换键，`retryUnchanged` 不带替换项。保留审核问题的安全零基位置，不透传未知字段。
- 已记录的最小契约差异供主编排对账，未改 Hub/规格：生成的 `Page_PostSummary` 内联 `topics.maxItems` 为 5，实际标准聚合与首页概要截断为 2；`TopicSearch.exactTopicId` 生成类型可空，但实际 serde 省略无精确命中的键，Bruno 的空搜索是 `{items:[]}`，此消费拒绝显式 `null`。聚合路由实现解析 UUID，消费按合同将 ID 作为不透明段，不仿造 UUID 业务规则；编码和畸形键替身用例不替代真实 Hub 的解析验收。

## 本次证据与剩余验收

Node `v24.22.3`，所有定向命令使用本机现有依赖，在 `sandbox-exec -p '(version 1) (allow default) (deny network*)'` 内运行。退出码及原始日志见证据目录。

| 定向项                                                                                                                                                                                                                     | 结果                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `node --test`（`tests/community-hub/{text,topics}.test.ts`、`tests/community-client/{hub-read,hub-topics}.test.ts`、`tests/community-client-write/hub-write.test.ts`、`tests/community-author-client/hub-author.test.ts`） | 37/37，无跳过；14 条新增 F7 用例。新增用例逐个断言共 99 次注入请求（84 业务，其中 18 写尝试；另 15 合成会话），均非 HTTP 回环。内容包含 1 次刻意送到远端门的拒绝写尝试，配置明示关闭、停止新写、换号旧确认和迟到结果均不多发。                                                             |
| 断言计数                                                                                                                                                                                                                   | `count-assertions.mjs` 用 `--import` 统计上述 6 个测试进程调用 `node:assert/strict` 七类断言共 2,202 次，包含夹具/受影响回归；两个新话题文件分别 512 / 276，作者文件（含旧回归）510。F9 旧微信宿主失败哨兵也覆盖话题 GET、带话题 POST 及停写同源查证；旧 SDK/RPC、媒体、对象、代理合计 0。 |
| `pnpm typecheck`；定向测试 `tsc --ignoreConfig --noEmit --strict --target es2022 --module nodenext --allowImportingTsExtensions --erasableSyntaxOnly --types node`；定向 ESLint `--max-warnings 0`                         | 全通过。LSP 静默无确认，不把静默作类型证据。                                                                                                                                                                                                                                               |
| `pnpm build`                                                                                                                                                                                                               | 离线静态构建通过，主包 1.21 MB；不打开 IDE，不证明 F7 模块进入页面或目标包已启用。                                                                                                                                                                                                         |

保全初轮失败：`node.initial` 36/37 是原 R7 测试把 `topics: []` 当非法富字段，按 B2 更新候选断言；`tests-type.initial` 的 glob 传入不存在路径，`tests-type.second` 是故意畸形的测试值需在测试边界传入（不是放宽生产 DTO）；最终 `*.frozen.log/.exit` 全通过。不改跟踪树、共享会话、构建配置、旧云/RPC、媒体、成绩或页面；不安装生产、不出网、不提交/推送。

仍需另行固定双方候选后用本机隔离 Hub 贯通：真实精确/前缀/包含/近期排序、Unicode 等价与预算耗尽 503、公开计数随末帖删除归零及已知零帖、真实 opaque 游标跨路径/应用拒绝及中途空续页、确切首提/修订位置及 DB 公开事务、仅重排/等价键或错应用 ID 拒绝、丢回执停写/换号/原键重放与无副作用、授权与清理。页面、Figma、WeChat DevTools、真机、4.3、媒体与 F7 测速附件另验，不代签。

## 候选恢复

证据固定路径 `~/.local/state/c2-f7.lxMBKzxM/`。`candidate/` 为 **14 路最终实现/测试**，`candidate.sha256` 自身 SHA-256 `b68ebbb2b47af69c7caa19dcf7a9ee295185cb3e21bd5c500276294206c5bbbb`；报告单独入整档 `SHA256SUMS`。`input/` 为 12 路原件，`input.sha256` 为原样校验清单。最终 9 路相对原件修改，2 路新话题测试，3 路原样（B6 两文件及既有写入回归）。恢复最终候选不再叠加底稿。仅从干净的固定前端基线，在**独立工位**执行：

```sh
e="$HOME/.local/state/c2-f7.lxMBKzxM"
(cd "$e" && shasum -a 256 -c SHA256SUMS)
while IFS= read -r f; do
  mkdir -p "$(dirname "$f")" && cp "$e/candidate/$f" "$f" || exit 1
done < "$e/candidate.paths"
shasum -a 256 -c "$e/candidate.sha256"
cp "$e/c2-f7-verification.md" docs/product/c2-f7-verification.md
```
