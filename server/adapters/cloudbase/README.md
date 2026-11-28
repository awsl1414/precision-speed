# CloudBase 本地交付与管理员验收

三个函数分别处理微信业务调用、审核回调与读图，以及社区配图审核和清理。交付以同一提交构建的三个 ZIP 和校验摘要为单位。 [微信云开发业务交付 ADR](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md)

## 本地构建

在 macOS 或 Linux 上按根项目约定安装锁定的构建依赖，再用实际的 Node.js **24.11.1** 和同套发行版的 npm 11 运行以下命令。准备系统 `zip` 和 `unzip`，并显式填写管理员确认的公开 AppID、环境 ID 和地域。`--out` 的上级目录须已存在，每次使用新的输出目录。

```sh
mkdir -p .tmp
/path/to/node-v24.11.1/bin/node server/adapters/cloudbase/release.mjs \
  --app-id "$TARGET_APP_ID" --env-id "$TARGET_ENV_ID" --region "$TARGET_REGION" \
  --out .tmp/cloud-release
```

交付目录包含 `precision_business.zip`、`precision_media_http.zip`、`precision_maintenance.zip` 和解包后的 `functions/`。构建从 npm 公共 registry 安装各函数锁定的 Linux x64 glibc 生产依赖，跳过安装脚本。预检解包并核对锁文件、版本和实际入口，检查 HTTP ZIP 根部 `scf_bootstrap` 的 `0755` 权限、LF 换行和启动命令，以及维护 ZIP 中 Sharp 和 libvips 的 Linux x64 glibc 二进制。`preflight.json` 记录本地 Node 版本、包体积、ZIP 与锁文件的 SHA-256、依赖与原生包版本。收到交付时可用 `shasum -a 256 *.zip` 对照摘要。

`cloudbaserc.example.json` 声明目标 `envId`、`region`、相对的 `functionRoot` 和三项函数设置。`function-env.example.json` 按实际入口列出环境变量。`null` 表示保持未配置，或在获准启用相应能力后由管理员在官方控制台填写。构建只消费命令上的公开目标字段，不读取环境变量模板或现有云配置。交付样例默认保留空触发器、空网关路由和关闭配图的配置，仓库内已有的 [CloudBase 项目配置](cloudbaserc.json) 继续供原业务工位使用。 [CloudBase CLI 配置](https://docs.cloudbase.net/en/cli-v1/config) · [函数字段与环境变量更新规则](https://docs.cloudbase.net/en/cli-v1/functions/configs)

本地预检范围为包体、依赖、入口和原生文件格式。锁定 SDK 的传输替身、Web 环回启动、维护入口及净化子进程的本地验证分别见 [业务包冒烟](business/media-integration.md#本地验证)、[Web 包冒烟](media-http/README.md#构建与本地验收) 和 [维护包冒烟](media-maintenance/execution.md#本地验收与打包)。运行状态、权限、回调和兼容性由隔离环境验收确认。

## 小程序构建配置

`mini-program-env.example.json` 列出构建所需的公开值，由管理员在隔离联调后提供，构建脚本不会读取此样例。`VITE_PRECISION_CLOUD_ENV` 使用目标 CloudBase 环境 ID，`VITE_PRECISION_COMMUNITY_IMAGE_ORIGIN` 使用媒体网关的 HTTPS 源。`VITE_PRECISION_COMMUNITY_UPLOAD_ORIGIN` 填写 `https://<COS_BUCKET>.cos.<COS_REGION>.myqcloud.com`，其中 `COS_BUCKET` 是包含腾讯云账号数字 APPID 后缀的完整桶名。上传源须为小写，省略端口、路径、尾斜杠、查询参数、片段及凭据。三个值都有效时才显示发帖选图入口。网关与 COS 桶分别登记为 `downloadFile` 和 `uploadFile` 合法域名。 [媒体权限与域名](media-cos/README.md#桶与权限) · [媒体网关配置](media-http/README.md#管理员配置)

各页广告单元 ID 由流量主在微信后台创建后提供，模板中的七处广告位均为空。公网 IP 自查配置同样留空，待供应商许可、合法域名和 iOS、Android 真机证据齐备后单独注入。 [微信广告配置](../../../src/features/advertising/ui/README.md#微信构建配置) · [网络详情自查](../../../src/platform/speed-test/README.md#网络详情自查及恢复条件)

## 函数设置

环境管理员先核对正式小程序 AppID `wx4019422773c0513e`、已登记的 CloudBase 环境 `cloud1-d4glydpw2e4d6678f`、小程序绑定、环境地域和额度。先指定隔离验收目标，核实后端为 V1（`scf`）且可选 `Nodejs24.11`。小程序构建的 `VITE_PRECISION_CLOUD_ENV`、DevTools 项目设置及三函数的预期 AppID、环境须对应同一目标。旧测试号只用于本地契约验证。 [CloudBase 后端版本](https://docs.cloudbase.net/cloud-function/v2) · [云交付目标](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#部署和管理员手动清单)

| 包                          | CloudBase CLI 类型 / SCF 入口                                                       | 初始超时 / 内存 |
| --------------------------- | ----------------------------------------------------------------------------------- | --------------- |
| `precision_business.zip`    | `Event` / `index.main`                                                              | 30 秒 / 256 MB  |
| `precision_media_http.zip`  | `HTTP` / Web，`scf_bootstrap` 使用 `/var/lang/node24/bin/node`，监听 `0.0.0.0:9000` | 15 秒 / 256 MB  |
| `precision_maintenance.zip` | `Event` / `index.main`，隔离验收后由管理员配置定时触发                              | 60 秒 / 1024 MB |

管理员可经 V1 控制台上传 ZIP 并保留执行权限。若使用 CloudBase CLI 的 COS 上传方式，代码目录取交付的 `functions/<函数名>`，关闭在线安装依赖并验证重打包保留 `node_modules` 和 Web 启动权限。CLI 的 `zip` 模式上限为 1.5 MB，与 SCF 控制台直接上传限制不同。样例用于审核设置差异，环境变量、触发器、网关和角色逐项在控制台确认。CLI 的覆盖选项可替换配置及触发器，环境变量的覆盖规则也随 CLI 版本变化。 [CLI 部署方式](https://docs.cloudbase.net/cli-v1/functions/deploy) · [SCF 代码包上传](https://cloud.tencent.com/document/product/583/73923) · [SCF 启动文件](https://cloud.tencent.com/document/product/583/56126) · [运行时路径](https://docs.cloudbase.net/cloud-function/runtime-support)

业务入口将预期 AppID 注入 `PRECISION_WX_APPID`，因为 `wx-server-sdk` 可能通过宿主的 `WX_APPID` 读取当前调用 AppID。HTTP 和维护入口使用 `WX_APPID`，三者同用 `CLOUDBASE_ENV`。发布环境用 `ALLOW_WX_DEVTOOLS=false`。隔离验收环境可显式放行 DevTools，真机仍按微信直达来源验收。 [微信服务端 SDK](https://www.npmjs.com/package/wx-server-sdk/v/4.0.2)

## 管理员手动交付

1. **记录隔离目标及恢复点。** 保存 Git 提交、三项包摘要、目标 AppID 和环境、当前可回退版本及各资源设置。核对版本真正生效的运行配置，保留原项目和现有权限。数据库集合、客户端拒绝读写规则与索引按各自维护入口配置。 [身份与文字社区](#集合和权限) · [排行](business/ranking-integration.md#集合与索引) · [举报](business/moderation-integration.md#集合权限与索引) · [作者](business/community-author-integration.md#部署索引和验收) · [话题](business/topic-integration.md#集合索引与验证) · [媒体](business/media-integration.md#集合和索引) · [审核工作](media-maintenance/README.md#扫描和权限) · [回调收件](media-http/README.md#管理员配置)
2. **配好独占私有桶和运行角色。** 使用同地域、仅本环境和 AppID 使用的独占 COS 桶，保持私有 ACL、未启用版本控制，按 COS 接入配置 staging 生命周期和微信上传合法域名。业务事件角色签发表单、读取并条件封存暂存对象。维护事件角色处理所需前缀和数据库记录，只可扮演指定审核角色，审核角色只读净化大图。HTTP 使用独立最小权限 CAM 凭据，读授权和当前业务状态、写验签收件箱，COS 仅能读净化前缀。仅 `precision_business` 可由小程序 SDK 调用。 [COS 桶、角色与 STS](media-cos/README.md#桶与权限) · [审核角色](media-cos/README.md#图片审核签发) · [维护配置](media-maintenance/execution.md#目标配置) · [HTTP CAM 权限](media-http/README.md#管理员配置) · [函数调用规则](#集合和权限)
3. **在官方控制台注入密钥。** 密钥持有人在微信官方后台取得应用密钥，业务与维护的 `WX_APP_SECRET` 仅经官方云控制台的各自函数环境变量注入。`IDENTITY_HASH_KEY` 使用稳定的 32 个随机字节作无填充 base64url 编码，变更前计划用户键和会话迁移。业务游标密钥及 HTTP 专用 CAM 密钥、回调 Token 和 EncodingAESKey 按对应函数在控制台分别注入。环境模板、公网客户端、构建产物和交付记录只携带公开配置或脱敏结果。对业务、维护的微信审核配置固定公网出口 IP、微信接口白名单、实际凭据刷新与额度。 [函数环境变量](https://docs.cloudbase.net/cloud-function/function-configuration/env) · [微信审核接入](#纯文字社区-v1) · [HTTP 回调配置](media-http/README.md#管理员配置)
4. **接通媒体 HTTPS 和消息推送。** `llz.asia` 仅为已备案的媒体网关候选父域。子域、DNS 和证书由管理员确认后使用。把同一正式 HTTPS 源用于业务签发、HTTP、维护配置与小程序的 `VITE_PRECISION_COMMUNITY_IMAGE_ORIGIN`。在网关仅挂载 `/wechat/message`（GET、POST）和 `/v1/community/image/{imageId}/{variant}`（GET），保留原路径、查询串及请求体或授权头，关闭共享缓存、改写及重定向。微信后台登记独立 COS 桶为 `uploadFile` 合法域名、媒体网关为 `downloadFile` 合法域名，并将消息推送设为 `<MEDIA_ORIGIN>/wechat/message`、安全模式、JSON。以真实微信 GET 和媒体审核 V2 POST 完成验收，核对隐私说明、相册和拍照权限、内容安全及留存范围。 [HTTPS 与回调操作](media-http/README.md#管理员配置) · [上传域名](media-cos/README.md#桶与权限) · [微信消息推送](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html)
5. **先隔离真机验收，再批准正式开放。** 用正式 AppID 的试验版与两微信账号在真实 iOS 和 Android 设备开启域名校验，记录系统、微信、基础库、renderer、试验版和对应函数版本。覆盖游客和登录换号、角色撤销、文字和九图发布与修订、真实上传与回调（含乱序、重投）、缩略图和大图、删帖和下架即时拒绝、过期对象清理和维护故障重跑。隔离目标核对真实 SCF 临时凭据、Sharp 原生冷启动、两图并发资源和库表索引、回滚与负权限。管理员核对部署代码、角色、菜单或小程序配置、网关和三函数实际配置一致后授权启用配图与正式定时触发。维护频率使用 ADR 的 `0 */1 * * * * *`，超时调整须同步维护预算与两种租约。 [联动验收矩阵](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#验证与交付矩阵) · [配图联动验收](../../../openspec/changes/add-community-post-images/tasks.md#3-联动验收) · [维护验收](media-maintenance/execution.md#目标配置)
6. **保留空测速登记。** `precision-speed-empty-v1` 是当前成绩登记，客户端正式测速节点继续留空。第三方测速由用户设备直连获准节点，禁止自建测速服务、通过媒体网关转发测速或把 COS 当测速节点。首个节点和档位沿用现有运营方许可、域名登记、小样本与全轮试验以及 iOS、Android 的发布签收流程。 [测速真机准入](../../../src/platform/speed-test/README.md#31-首次受限联调) · [成绩登记](business/ranking-integration.md#发布登记和配置)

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

在仓库根目录运行以下命令复查，基线审计预期退出码为 1。已缓存锁定依赖时可为单独的业务包构建设置 `npm_config_offline=true`。构建和身份用例均使用实际 Node.js 24.11.1。

```sh
runtime=server/adapters/cloudbase/business/runtime
baseline=$(mktemp -d)
for file in package.json package-lock.json; do
  git show "bb4e1d8:$runtime/$file" > "$baseline/$file"
done
(cd "$baseline" && npm audit --omit=dev --json --registry=https://registry.npmjs.org)
(cd "$runtime" && npm audit --omit=dev --json --registry=https://registry.npmjs.org)
node24 server/adapters/cloudbase/business/build.mjs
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
