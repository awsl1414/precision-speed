# `precision_business` 云函数

事件入口处理微信会话、纯文字社区、作者查询、公开话题、举报和排行 V1。微信会话和社区的数据库、审核配置见下文。 [举报 CloudBase 接入](business/moderation-integration.md) · [排行 CloudBase 接入](business/ranking-integration.md) · [微信云开发业务交付 ADR](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md)

## 本地构建

在已安装根项目依赖的 macOS 或 Linux 工作区执行。构建使用项目的 Node 26、Vite、npm 11 和系统 `zip`。函数的运行目标为 Node.js 24.11。

```sh
node --test tests/cloud-identity/*.test.ts
node server/adapters/cloudbase/business/build.mjs
unzip -tq server/adapters/cloudbase/dist/precision_business.zip
```

构建生成 `dist/precision_business/` 和 `dist/precision_business.zip`。ZIP 根目录包含 CommonJS `index.js`（导出 `main`）、独立清单和锁文件，以及 `npm ci` 安装的生产依赖。应用代码由 Vite 从现有 TypeScript 模块打包，SDK 由函数自己的锁文件固定为 `wx-server-sdk` 4.0.2。构建只从 npm 公共 registry 安装锁定版本，跳过依赖安装脚本。

## 函数设置

环境管理员先确认发布主体为 `wx4019422773c0513e`、环境为 `cloud1-d4glydpw2e4d6678f`，核对小程序绑定、环境区域与数据库额度，并在控制台确认后端为 V1（`scf`）且可选 `Nodejs24.11`。[CloudBase 后端类型](https://docs.cloudbase.net/cloud-function/v2) · [CloudBase 函数配置](https://docs.cloudbase.net/cli-v1/functions/configs)

| 字段                 | 值                                                             |
| -------------------- | -------------------------------------------------------------- |
| `envId`              | `cloud1-d4glydpw2e4d6678f`                                     |
| `functionRoot`       | `./dist`，相对 [cloudbaserc.json](./cloudbaserc.json)          |
| 名称、类型、入口     | `precision_business`、`Event`、`index.main`                    |
| 运行时、内存、超时   | `Nodejs24.11`、256 MB、30 秒                                   |
| 依赖安装、触发器     | `installDependency: false`。微信云调用触发，定时触发器列表为空 |
| `PRECISION_WX_APPID` | `wx4019422773c0513e`                                           |
| `CLOUDBASE_ENV`      | `cloud1-d4glydpw2e4d6678f`                                     |
| `ALLOW_WX_DEVTOOLS`  | 发布环境使用 `false`。独立验收环境可显式设为 `true`            |

授权部署者可在本目录使用 CloudBase CLI，以 COS 上传模式从 `dist/precision_business/` 发布本地依赖，或通过支持关闭依赖安装的授权上传入口提交 ZIP。记录所用 Git 提交和环境中的函数版本。保持 SDK 调用作为该函数的入口，公网网关路径留空。[CloudBase CLI 部署配置](https://docs.cloudbase.net/cli-v1/functions/deploy)

ADR 的公开 AppID 配置 `WX_APPID` 在函数中以 `PRECISION_WX_APPID` 注入。`wx-server-sdk` 可能从宿主的 `WX_APPID` 读取当前调用 AppID，预期 AppID 需要独立的配置来源。[微信服务端 SDK](https://www.npmjs.com/package/wx-server-sdk/v/4.0.2)

密钥持有人在函数的服务端环境变量中注入 `IDENTITY_HASH_KEY`，值为 32 个随机字节的无填充 base64url 编码。环境变量变更后确认函数版本使用预期的密钥配置。使用稳定密钥，并在变更前规划用户键迁移，因为密钥变更会改变既有用户键和会话绑定。应用、构建和部署配置文件中只使用表中的公开参数。V1 运行身份使用平台自动下发的临时凭证，管理员需确认该身份对本环境集合的访问权限。[函数环境变量](https://docs.cloudbase.net/cloud-function/function-configuration/env) · [CloudBase 后端类型](https://docs.cloudbase.net/cloud-function/v2)

## 集合和权限

在文档型数据库中创建以下四个集合。各集合使用 `_id` 的内置唯一主键。

| 集合              | `_id`                                       | 其余字段、索引和维护方式                                                                                                                                                    |
| ----------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`           | AppID 和 OpenID 的带密钥摘要，64 位十六进制 | `nickname` 为字符串                                                                                                                                                         |
| `nickname_claims` | 昵称的 6 位大写十六进制短码                 | `userId` 为 `users._id`                                                                                                                                                     |
| `sessions`        | 会话凭证的 64 位十六进制哈希                | `userId`、`appId`、`environmentId` 为字符串，`expiresAtMs` 为 Unix 整毫秒，`revokedAtMs` 为 `null` 或 Unix 整毫秒。创建 `(expiresAtMs ASC, _id ASC)` 普通组合索引供清理使用 |
| `maintainers`     | `users._id`                                 | `enabled` 为布尔值。管理员以验收账号生成的唯一昵称查询 `users._id`，再在此集合写入或撤销角色                                                                                |

分别给四个集合应用以下客户端安全规则。函数对 `users`、`nickname_claims` 和 `sessions` 执行业务读写，对 `maintainers` 只执行业务读取。控制台角色管理限定为经授权的环境管理员。[文档型数据库安全规则](https://docs.cloudbase.net/database/security-rules) · [索引管理](https://docs.cloudbase.net/database/data-index)

```json
{ "read": false, "write": false }
```

函数客户端访问规则在环境的云函数权限控制中应用。入口随后核验 SDK 提供的 AppID、环境和微信调用来源。[CloudBase 函数访问控制](https://docs.cloudbase.net/cloud-function/security-rules)

```json
{
  "*": { "invoke": false },
  "precision_business": { "invoke": true },
  "precision_maintenance": { "invoke": false },
  "precision_media_http": { "invoke": false }
}
```

## 目标环境验收

待授权人员在环境中验证微信端直达上下文、非直达来源拒绝、登录后账号绑定及换号、同号并发登录、冲突后事务回滚、撤销与维护去权。用客户端 SDK 验证四个集合的读写拒绝，并核对函数规则和会话索引。会话读取按 7 天截止即时拒绝，物理清理由 ADR 中单独的维护入口接续。

## 生产依赖审计

2026-11-28 使用 npm 11.20.0 和公共 registry 执行 `npm audit --omit=dev`。基线 `dev@bb4e1d8` 报告 5 项高危和 1 项中危，包含上游依赖链条目。npm 的整树修复建议将 `wx-server-sdk` 降到 2.5.3。微信 SDK 的稳定版仍为 4.0.2，升级到测试版也仍会引入受影响的 Axios。本包保留 `wx-server-sdk@4.0.2 → @cloudbase/node-sdk@3.17.2`，仅对该 Node SDK 的两个子依赖应用定版本覆盖。更新后生产审计为 0 项，实际打包依赖从 100 个减至 95 个。[npm 审计说明](https://docs.npmjs.com/cli/v11/commands/npm-audit/) · [微信 SDK 发布记录](https://github.com/wechat-miniprogram/wx-server-sdk#wx-server-sdk-%E6%9B%B4%E6%96%B0%E6%97%A5%E5%BF%97)

| 基线依赖链                                                                                | 公告和处理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@cloudbase/node-sdk → axios@0.27.2`                                                      | 受影响范围涉及代理、请求配置、资源限制和浏览器 XSRF 等。覆盖到仍获上游安全维护的 0.x 分支中的 0.34.0，这是本次审计命中的公告均已修复的最低 0.x 版本。[支持策略](https://github.com/axios/axios/security#supported-versions) · [0.34.0 发布说明](https://github.com/axios/axios/releases/tag/v0.34.0) · [GHSA-9fr6-4gfg-395g](https://github.com/advisories/GHSA-9fr6-4gfg-395g)                                                                                                                                                                                   |
| `@cloudbase/node-sdk → @cloudbase/database@1.4.3 → lodash.set@4.3.2 / lodash.unset@4.5.2` | 两个独立包均命中原型污染公告。独立 `lodash.unset` 已在 4.18.0 修复，独立 `lodash.set` 尚无修复版。覆盖到数据库 1.x 的 1.5.1，发布包已移除这两个依赖，并将 BSON 由 4.7.2 升到 6.10.4。数据库 1.5.1 在 npm 标为 `next`，当前入口的兼容依据为发布包源码核对和本地验证。[数据库 1.5.1 清单](https://registry.npmjs.org/@cloudbase/database/1.5.1) · [lodash.set 公告](https://github.com/advisories/GHSA-p6mc-m468-83gw) · [lodash.unset 公告](https://github.com/advisories/GHSA-xxjr-mmjv-4gpg) · [数组路径公告](https://github.com/advisories/GHSA-f23m-r3pf-42rh) |

身份入口使用 `getWXContext()` 读取微信上下文，使用 `init({ env: DYNAMIC_CURRENT_ENV })` 和 `database({ throwOnNotFound: false })` 连接当前环境。三个身份操作只使用按主键读取、单条插入、更新撤销时间和 `runTransaction(callback, 0)`。数据库请求经 Node SDK 自带的 HTTP 请求层发出，V1 SCF 的临时凭证由环境变量提供。Axios 仍由 SDK 加载，也供非 SCF 环境探测元数据使用。数据库 1.4.3 中两个 Lodash 包的调用位于实时监听的变更合并路径。1.5.1 的监听机制依赖注入的 WebSocket 客户端，3.17.2 的服务端数据库初始化只注入请求类。引入 `watch()` 前须重新核对 SDK 组合并验证监听。

基线和更新后的函数 ZIP 均通过真实依赖安装、Vite 构建和 ZIP 完整性检查。使用禁网的 Node.js 24.11.1 加载解包后的 CommonJS 入口，替换最外层 HTTP 传输，以合成环境变量和响应验证 SDK 读取上下文、动态环境、临时凭证签名、缺失文档返回 `null`、单条插入与更新、事务提交和冲突回滚重试。两版的数据库动作序列和会话毫秒值的 EJSON 编码一致，Axios 元数据读取也通过内存适配器验证。现有服务端和客户端身份用例在禁网环境中通过 25 项。

在仓库根目录运行以下命令复查，基线审计预期退出码为 1。已缓存锁定依赖时可为构建设置 `npm_config_offline=true`。身份用例使用 Node.js 24.11.1，构建使用本地构建一节的 Node 26。

```sh
runtime=server/adapters/cloudbase/business/runtime
baseline=$(mktemp -d)
for file in package.json package-lock.json; do
  git show "bb4e1d8:$runtime/$file" > "$baseline/$file"
done
(cd "$baseline" && npm audit --omit=dev --json --registry=https://registry.npmjs.org)
(cd "$runtime" && npm audit --omit=dev --json --registry=https://registry.npmjs.org)
node server/adapters/cloudbase/business/build.mjs
unzip -tq server/adapters/cloudbase/dist/precision_business.zip
npm --prefix server/adapters/cloudbase/dist/precision_business ls --omit=dev \
  wx-server-sdk @cloudbase/node-sdk @cloudbase/database axios bson lodash.set lodash.unset
node24 --test tests/cloud-identity/*.test.ts tests/identity-client/*.test.ts
```

将 `node24` 换成本机 Node.js 24.11.1 的可执行路径。发布前重跑锁文件审计，并由获授权人员在目标 V1 环境完成上文验收，重点核对平台注入的临时凭证、实际文档读写以及冲突后的事务回滚。后续仅在上游稳定 SDK 的锁定依赖已通过同样的审计、包装和身份验收后移除覆盖。

## 纯文字社区 V1

同一 `precision_business` 事件入口提供公开帖子列表、详情和回复列表，以及登录后的发帖、发回复和本人删除。继续使用上文的 AppID、云环境、身份密钥和微信直达权限。 [业务交付 ADR](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md)

在同一文档型数据库创建下列集合。各集合使用 `_id` 的内置唯一主键，对小程序客户端设置 `{ "read": false, "write": false }`。使用事件函数的环境运行身份完成读取和事务写入，公开页面也通过该函数读取。 [数据库安全规则](https://docs.cloudbase.net/database/security-rules) · [索引管理](https://docs.cloudbase.net/database/data-index)

- `posts` 的 `_id` 为确定性帖子 ID。字段为 `ownerId`、`nickname`、`category`、`title`、`body`、`submittedAtMs`、`state`、`revision` 和 `replyCount`，按状态附 `publishedAtMs`、`deletedAtMs` 或 `reviewFailure`。创建普通组合索引 `(state ASC, publishedAtMs DESC, _id DESC)` 和 `(state ASC, category ASC, publishedAtMs DESC, _id DESC)`。
- `replies` 的 `_id` 为确定性回复 ID。字段为 `postId`、`ownerId`、`nickname`、`body`、`publishedAtMs`、`state`，删除时附 `deletedAtMs`。创建普通组合索引 `(postId ASC, state ASC, publishedAtMs ASC, _id ASC)`。
- `mutation_receipts` 的 `_id` 为用户、操作和请求号的摘要。字段为 `payloadDigest`、`purgeAtMs` 和 `result`，结果记录目标 ID 或规范化审核失败。创建普通组合索引 `(purgeAtMs ASC, _id ASC)` 供后续按期限清理。业务入口保留 30 天回执所需的清理时间为 Unix 整毫秒，物理清理由维护入口接续。

发布环境在函数服务端注入 `CURSOR_SIGNING_KEY` 和 `WX_APP_SECRET`。`CURSOR_SIGNING_KEY` 使用稳定的 32 个随机字节并编码为无填充 base64url，同一环境的各函数实例使用相同值。缺失或格式无效时，函数会从 `IDENTITY_HASH_KEY` 按 AppID 和环境分域派生备用游标密钥，供社区浏览、作者查询、话题聚合和举报分页使用。作者查询的签名绑定 AppID 和环境，话题和举报分别按用途、AppID 和环境派生签名密钥。切换密钥会使旧游标失效，用户从第一页恢复。

待开通审核时可省略 `WX_APP_SECRET`，保持公开浏览可用。新的文本提交返回可重试的 `REVIEW_UNAVAILABLE`，领域服务照常保存私有审核状态或回执，已确认的请求可按幂等契约重放，作者仍可删除。启用发布时由密钥持有人注入 `WX_APP_SECRET`，并给函数配置固定公网出口，将出口 IP 登记到微信接口白名单。HTTPS 稳定凭据在函数实例内按返回期限缓存。每次 HTTPS 请求的超时为 2.5 秒，凭据失效时重新取证并重试一次。运维诊断仅保留脱敏信息，关闭日志中的审核请求体、URL 查询参数和凭据。 [微信稳定凭据](https://developers.weixin.qq.com/miniprogram/dev/server/API/mp-access-token/api_getstableaccesstoken.html) · [微信文本审核 V2](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_msgseccheck.html)

```sh
node --test tests/cloud-identity/*.test.ts tests/identity-client/*.test.ts tests/community-text/*.test.ts tests/cloud-community-route/*.test.ts
node server/adapters/cloudbase/business/build.mjs
unzip -tq server/adapters/cloudbase/dist/precision_business.zip
node --permission --allow-fs-read='*' tests/cloud-community-route/package-smoke.mjs
```

以上验收使用 SDK 或请求替身。实际环境待授权人员验证集合权限和组合索引命中、缺失键并发创建与回滚、分页时的删除可见性、微信账号近期访问要求以及固定出口下的稳定凭据刷新和审核额度。

## 举报与下架 V1

`precision_business` 提供 `community.report`、`moderation.reports`、`moderation.report` 和 `moderation.takeDown`。每次请求使用微信上下文绑定会话，维护操作重新读取 `maintainers.enabled`。上线前创建举报所需集合并应用访问规则与组合索引。社区作者删除同样需要 `report_cases`，删除目标、关闭对应待处理案件和写入回执在同一事务内提交。 [举报集合与权限](business/moderation-integration.md#集合权限与索引)

下架事务写入内容状态、可见回复数、案件、审计、回执和 `moderation.cleanup` 工作项。提交结果不明时，重发原 `mutation` 以读取已提交结论。话题和媒体接入可通过装配参数 `moderation.stageRelatedEffects` 在原 SDK 事务中登记存储变更，通过 `moderation.readEvidenceImageIds` 接入案件图片授权。 [下架联动与清理工作](business/moderation-integration.md#下架联动与清理工作)

SDK 替身用例覆盖举报授权、并发、删除和下架回滚。禁网 ZIP 冒烟使用 Node.js 24.11.1 加载解包后的 CommonJS 入口，在实际锁定 SDK 的 HTTP 传输层使用替身，覆盖身份、社区、排行、四条举报路由和提交结果不明后的回执重放。

```sh
node24 --test tests/cloud-{identity,community-route,moderation,ranking}/*.test.ts tests/moderation/*.test.ts
snapshot=$(mktemp -d)
unzip -q server/adapters/cloudbase/dist/precision_business.zip -d "$snapshot"
node24 --permission --allow-fs-read='*' tests/cloud-community-route/package-smoke.mjs "$snapshot"
```

将 `node24` 换成本机 Node.js 24.11.1 的可执行路径，在系统禁止网络访问的环境中执行冒烟命令。目标环境由授权人员另行验证索引、集合和函数权限、并发写入隔离、回滚及跨实例提交可见性。 [举报验证范围](business/moderation-integration.md#验证范围)

## 作者查询与公开话题 V1

`precision_business` 通过绑定当前微信账号的会话提供 `community.mine`、`community.myPost` 和 `community.draftStatus`。`community.topicSearch` 和 `community.topicPosts` 支持游客，聚合页只对会话校验通过且归属该账号的帖子返回 `mine`。下架后的作者详情保留识别字段，删除后作者列表跳过该帖。已公开的作者详情和话题聚合在媒体授权接入前均显示零图，作者私有详情仅返回资产 ID。

部署前给 `posts` 添加 `(ownerId ASC, submittedAtMs DESC, _id DESC)`，创建 `topics` 及 `topic_links` 并应用下列指南中的组合索引。只给业务运行身份授予两个话题集合的读取权限，客户端继续使用 `{ "read": false, "write": false }`。验收按指南使用隔离环境中预置的公开话题、关联和父帖。写入话题及媒体公开需接入完整生命周期事务后再开放。 [作者接入与验收](business/community-author-integration.md) · [话题集合、索引与验证](business/topic-integration.md#集合索引与验证)

沿用上节的 ZIP 冒烟命令可同时验证五条读取路由、跨实例游标、换号、下架、删除、原草稿重传、版本冲突和富内容字段隔离。其他 SDK 替身用例覆盖作者分页跨批、话题查询预算、签名过期和权限核验期间的版本变化。包内冒烟只使用合成微信上下文和 SDK HTTP 传输替身。真实云环境的索引、排序、权限与跨实例提交可见性由协调方验证。

```sh
node24 --test tests/cloud-{identity,community-route,moderation,ranking,topics}/*.test.ts \
  tests/{community-author,community-text,community-topic-server,moderation,ranking,identity-client}/*.test.ts
```
