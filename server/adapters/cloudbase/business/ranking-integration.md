# 排行 CloudBase 接入

排行在共用 V1 事件入口提供 `ranking.list`、`ranking.compare`、`ranking.status`、`ranking.publish` 和 `ranking.withdraw`。数据形状继续使用 [排行领域 DTO](../../../modules/ranking/model.ts)，与排行客户端的请求和响应一致。

## 事件入口

[业务入口](index.ts)先核验 SDK 提供的微信上下文，再使用共用 V1 解码器校验信封。解码器接受字符串操作名，各业务路由按归属匹配操作并校验输入。排行成功响应沿用领域 DTO，请求号和服务时间由共用入口生成。

`ranking.list` 可选传入 `includeMineRevision: true`。通过身份核验的记录所有者收到 `mine: true` 和 `mineRevision`，用于在另一台设备上确认 `ranking.withdraw` 的 `expectedRevision`。其余列表项省略本人字段。旧调用方省略参数时仍使用原 V1 响应。轮次 ID、内部所有者和 IP 均不进入查询投影。

[CloudBase 装配](cloudbase.ts)在首个已通过入口核验的排行请求上读取发布配置，成功初始化后在实例内复用排行服务。身份、社区和排行共用延迟连接的 `database({ throwOnNotFound: false })`，排行与社区共用事务冲突重试。未知提交结果使用原 V1 `mutation` 重试，由回执返回当前状态。配置缺失或无效，以及 SDK 或存储异常，均以脱敏、可重试的 `UNAVAILABLE` 响应。排行配置异常仅影响排行操作。

未来启用社区成绩附件时，在帖子版本写入的同一 SDK 事务调用 `cloudbaseScoreClaimTransaction(transaction)`，与 `validateScoreReport`、`prepareScoreClaim` 一起复用发布版本和 `score_claims`。重复报告保留第一次接受时间，附件可在独立于排行的生命周期内使用。

## 发布登记和配置

缺省省略 `SCORE_CATALOG_REVISION`，排行路由返回 `UNAVAILABLE`。当前[包内登记](ranking-release.ts)只有 `precision-speed-empty-v1`。配置齐备后可验证空榜和状态查询，成绩接收未开放。

新版本结合 [测速节点签收](../../../../openspec/changes/add-network-speed-test/transport-decision.md#核心接口与可用替身) 提供正式登记。现有测速清单验证域名许可、协议、档位字节边界及 iOS 和 Android 证据。每个通过的档位须有该次签收对应的上传、下载数值上限。历史已签收档位退役时，把原 ID、名称、档位和上限移入 `retiredCombinations`，使旧记录可以显示、查询状态、撤回和按历史版本复算。部署环境只能从包内已登记的修订选取版本。验收替身放在测试目录，`kind: 'fixture'` 的登记会被拒绝。签收证据的审阅发生在登记入库之前。

| 参数                                                              | 用途                                                                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `PRECISION_WX_APPID`、`CLOUDBASE_ENV`、`ALLOW_WX_DEVTOOLS`        | 共用入口核验调用方和环境。每个业务数据库数据分区仅服务一个 AppID。                                                                         |
| `SCORE_CATALOG_REVISION`                                          | 小程序和业务环境共同选用的发布登记版本。                                                                                                   |
| `CURSOR_SIGNING_KEY`                                              | 服务端注入 32 个随机字节的无填充 base64url。轮换时已签发游标从首屏恢复。                                                                   |
| `IDENTITY_HASH_KEY`                                               | 沿用身份密钥。以独立用途摘要生成可信 OpenID 的比较限频键。限频记录保存键、计数和清理时间。缺失 OpenID 的可信微信调用共享该环境的游客额度。 |
| `RANKING_PUBLICATION_LIMIT`、`RANKING_PUBLICATION_WINDOW_SECONDS` | 每账号每固定时段可转入公开状态的次数，含重发公开。配置正整数，时段最长 86400 秒。配额和发布原子提交。                                      |
| `RANKING_COMPARISON_LIMIT`、`RANKING_COMPARISON_WINDOW_SECONDS`   | 每可信微信调用者每固定时段的有效比较次数。配置正整数，时段最长 86400 秒。计数包含已开始但聚合失败的查询。                                  |
| `RANKING_MAX_SAMPLES`                                             | 单次聚合允许的匹配样本数。整型，至少 1。达到预算上限后再发现一条即返回 `UNAVAILABLE`。按隔离环境的索引和配额验证结果设定。                 |

### 配套构建

在仓库根目录的同一发布提交运行下列命令。导出器从云函数打包使用的登记中校验并导出两个公开输入。未登记或无效的修订以非零状态退出。小程序现有构建读取导出的 JSON 字符串，独立的出口配置仍按[测速发布配置](../../../../src/platform/speed-test/README.md)注入。云端配置使用同一输出中的 `SCORE_CATALOG_REVISION`，服务端密钥由环境管理员注入。 [云函数构建和函数设置](../README.md)

```sh
(
  set -eu
  release_dir=$(mktemp -d)
  revision=precision-speed-empty-v1
  node server/adapters/cloudbase/business/export-ranking-release.mjs "$revision" \
    > "$release_dir/ranking-inputs.json"
  cloud_revision=$(jq -er '.SCORE_CATALOG_REVISION' "$release_dir/ranking-inputs.json")
  test "$cloud_revision" = "$revision"
  manifest=$(jq -er '.VITE_PRECISION_SPEED_TEST_MANIFEST' "$release_dir/ranking-inputs.json")
  VITE_PRECISION_SPEED_TEST_MANIFEST="$manifest" \
  VITE_PRECISION_SPEED_TEST_EGRESS='' pnpm build
  node server/adapters/cloudbase/business/build.mjs
  archive=server/adapters/cloudbase/dist/precision_business.zip
  unzip -tq "$archive"
  git rev-parse HEAD
  shasum -a 256 "$release_dir/ranking-inputs.json" "$archive"
)
```

保存提交、修订和两个校验和。导出的清单 JSON 含 `rankingRevision`。小程序用它选择同一包内登记，并核对有效节点与口径是否一致。未匹配发布登记的测量结果只供本机查看。

## 集合与索引

每个集合应用客户端规则 `{"read":false,"write":false}`。下表未标方向的字段采用升序。数据格式、投影、窗口和保留期限见 [成绩接入及排行计算](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算)。

| 集合                | 主键与复合索引                                                                                                                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `score_claims`      | 同排行与附件的 `scoreKey`。保留已接受轮次的所有者、摘要和首次接受时钟。                                                                                                                             |
| `rank_records`      | `recordId = scoreKey`。索引 `(state, finishedAtMs DESC, publishedAtMs DESC, _id DESC)`、`(expiresAtMs, _id)`。撤回时整文档替换为最小状态。到期即时从读结果移出，后续清理保留状态和版本。            |
| `rank_clocks`       | 由应用、环境、节点和口径派生。变更时在同一事务更新版本；比较每次直接读最新已提交的版本。                                                                                                            |
| `rank_intervals`    | 由 `scoreKey` 和 `fromRevision` 派生。索引 `(nodeId, methodId, finishedAtMs, fromRevision, toRevision)`、`(purgeAtMs, _id)`。速率与记录中的速率及延迟使用 EJSON Double。样本在原截止后再保留 7 天。 |
| `mutation_receipts` | 复用社区回执集合及 `(purgeAtMs, _id)` 索引。排行键有独立的哈希用途，并保存结果记录 ID 和摘要 30 天。                                                                                                |
| `rank_rate_limits`  | 由应用、环境、操作类型、调用者、窗口宽度和时段起点派生。索引 `(purgeAtMs, _id)`。时段结束后额外留一段同等长度供清理延迟。                                                                           |

## 本地验收

在仓库根目录运行下列命令，将 `node24` 换成本机 Node.js 24.11.1 的可执行路径。带已签收形状的测试替身完成五项成功路由。解包冒烟经锁定的微信 SDK 执行真实 CommonJS 入口，以包内空登记验证出错隔离、空榜、状态及历史撤回重放。禁网由宿主提供，下例使用支持用户和网络命名空间的 Linux。数据库和微信审核请求使用进程内替身。

```sh
node24 --test tests/cloud-ranking/*.test.ts tests/ranking/*.test.ts \
  tests/cloud-identity/*.test.ts tests/cloud-community-route/*.test.ts
unpacked=$(mktemp -d)
unzip -q server/adapters/cloudbase/dist/precision_business.zip -d "$unpacked"
unshare --user --map-root-user --net -- node24 --permission --allow-fs-read='*' \
  tests/cloud-community-route/package-smoke.mjs "$unpacked"
```

获得云端验收授权后，在隔离环境验证复合索引计划、事务冲突与跨实例读、EJSON Double 的落库和读取、7 天容量以及保留清理。聚合在同一管道产出三个数量，匹配样本预算之外的查询超时依赖 SDK 与平台限制。 [事务](https://docs.cloudbase.net/database/transaction) · [索引](https://docs.cloudbase.net/database/data-index) · [聚合](https://docs.cloudbase.net/api-reference/server/node-sdk/database/aggregate)
