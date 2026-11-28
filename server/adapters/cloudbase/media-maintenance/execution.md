# 社区配图维护执行接入

SCF V1 定时入口 `index.main` 为每个进程保留一个 `createScfMediaMaintenance(options)` 实例。触发时使用 SCF `context`。AppID、私有 COS 桶及地域、媒体域名、专用审核角色 ARN 和函数配置时限由受信任的服务端配置提供。微信 AppSecret 由运行环境注入。函数使用 `getRemainingTimeInMillis` 或 `time_limit_in_ms`，取配置上限与剩余时间的较小值后扣除 `reserveMs`。工作和对象租约均须至少覆盖配置的函数时限。 [云交付契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图)

## 持久化装配

`ScfMaintenanceOptions.openPersistence(invocation)` 接收本次运行角色的 `roleCredentials`、毫秒截止时间和取消信号，按固定 AppID、环境和桶返回 `ScfMaintenancePersistence`。生产入口使用 CloudBase Node SDK `3.17.2` 和 database `1.5.1` 装配审核与媒体事务、扫描和留存回收。每次扫描及事务获得合并后的 `MediaStoreBudget`。锁定的 SDK 未传递取消信号，运行装配在其 HTTP 传输里销毁到期请求，保留 SDK 的签名、序列化和事务协议。升级 SDK 时要重新验证环回取消用例。仍有预算时由 SDK 回滚失败事务。若预算已用完，未提交事务由服务端到期回收，回执状态未知则由下一次触发复核持久状态。 [审核事务及索引](README.md#扫描和权限) · [媒体存储契约](../../../modules/community-media/README.md#对象存储及处理)

| 端口                | 装配要求                                                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `imageReview`       | 对当次 AppID 合并工作和收件索引，最多扫描 50 项。`publishPost` 复用公开事务，原子处理帖子、附件、话题关联与计数。存在已过期活动工作时继续由核心领取和推进。                                                           |
| `media`             | `scanCleanup` 使用到期索引和稳定次序，每次最多 50 项。事务复核对象记录、租约和证据留存，再执行已有媒体清理。                                                                                                          |
| `purgeExpired`      | 按 `(purgeAtMs,_id)` 检索并处理本作用域最多 50 个已到期候选，删除前事务复核。工作只回收 `done/cancelled`，收件只回收 `processed/archived`，trace 按各自保留截止回收。返回已提交的删除数。下一次从仍然到期的候选继续。 |
| `inspectionCursors` | 由环境、AppID、桶和前缀隔离。`read` 返回不透明版本与原样 COS marker，缺失返回 `null`。`advance` 在版本仍匹配时原子替换记录并产生新版本，翻到末页时写入 `marker: null`，下一批从首屏开始。失败或预算耗尽可重读整页。   |

每个已配置前缀每批至多扫一页。页面全部观察后才提交游标。观察失败或预算用尽时，下一次从已持久化的游标继续。新发现的对象沿用现有孤儿登记和 24 小时宽限，由独立的清理阶段按对象租约复核后删除。各阶段可独立完成。实例内同时执行最多两个审核工作，重叠触发返回 `busy`。定时调用日志记录计数和脱敏诊断。

### 巡检游标集合

`media_inspection_cursors` 使用内置唯一 `_id`。运行入口按 `appId`、`environmentId`、完整桶名 `bucket` 和规范媒体 `prefix` 生成确定键，点读限 1 条并核对记录范围。首次推进插入该键，已有游标以匹配完整范围及旧 `version` 的单文档条件更新推进。每次成功写入新版本，即使是终页的 `marker: null`。终页记录持续保留，下一批从首屏开始。并发冲突留给下一批复读。请求发出后若取消或回执丢失，服务端可能已应用写入。下一次触发按持久状态决定是否重放该页。

启用前在目标环境创建集合并配置小程序客户端规则 `{"read":false,"write":false}`。使用 `precision_maintenance` 当次 SCF 运行角色，授予本环境该集合的点读、插入、条件更新权限。集合管理、删除权限和跨环境访问留在角色授权之外。保持内置唯一索引，无需额外索引。只有点读成功且结果为空才从首屏起步。授权、集合或记录异常产生 `inspectionFailed`。日志和验收记录只保留操作结果及计数，游标值、对象键、原图、角色凭据和其他环境记录由对应受限存储管理。 [CloudBase CAM 授权粒度](https://cloud.tencent.com/document/product/598/98174) · [客户端规则](https://docs.cloudbase.net/database/security-rules)

## 净化和审核传输

工作者使用已登记的派生尝试 ID 和封存 ETag 执行 COS 条件读取。实际字节交给本地 Sharp，达到截止时间会终止净化子进程并等待退出。两份派生分别条件写入并 HEAD 核实，通过现有事务登记后才开始审核。损坏字节记为 `invalid`，未支持的格式与动画记为 `unsupported`，存储、编码和预算故障交给核心的有界恢复。COS 或微信已经接收的请求可能在本机取消后完成，状态仍按已登记的对象键、请求租约与当版审核证明复核。

SCF 运行角色凭据仅从当次 `context` 的三个 `TENCENTCLOUD_*` 字段读取，兼容其 `environment` JSON 表示。运行角色只获准扮演配置中的专用角色。专用角色仅能 `GetObject` 同桶的净化大图 `community-media/derived/*/full`。STS 使用 API 3.0 TC3 POST，携带本次 SCF 会话令牌，申请一小时凭据并以响应 `ExpiredTime` 核实实际到期。COS 签名要求新凭据能够覆盖完整 40 分钟窗口。微信使用现有 stable token 和 V2 异步审核传输，凭证错误可限次刷新。近期访问限制和不明受理结果按暂不可用处理。 [SCF context 字段](https://cloud.tencent.com/document/product/583/9210) · [SCF 凭据更新](https://cloud.tencent.com/document/faq/583/9180) · [STS AssumeRole](https://cloud.tencent.com/document/product/1312/48197) · [TC3 签名](https://cloud.tencent.com/document/product/876/34813) · [COS 权限](../media-cos/README.md#桶与权限)

## 目标配置

函数名为 `precision_maintenance`，类型为 `Event`，入口 `index.main`，运行时 `Nodejs24.11`，`installDependency` 设为 `false`，CloudBase 客户端调用规则设 `invoke:false`。定时触发器以 `0 */1 * * * * *` 为一分钟间隔示例。可从 `timeout=60` 秒和 `memorySize=1024` MiB 开始本地或测试环境容量验收，再按两张最大图片同时处理的测量值确定目标设置。租约应同步覆盖函数配置超时。 [CloudBase 函数配置](https://docs.cloudbase.net/cli-v1/functions/configs) · [SCF 定时触发器](https://cloud.tencent.com/document/product/583/9708)

环境变量使用 `WX_APPID`、`CLOUDBASE_ENV`、`COS_BUCKET`、`COS_REGION`、`MEDIA_ORIGIN` 和 `MEDIA_REVIEW_ROLE_ARN`。单独注入 `WX_APP_SECRET`。上述 60 秒示例对应 `MEDIA_FUNCTION_TIMEOUT_MS=60000`、`MEDIA_FUNCTION_RESERVE_MS=3000`、`MEDIA_REVIEW_LEASE_MS=60000`、`MEDIA_OBJECT_LEASE_MS=60000`。运行角色按本环境的数据库和私有 COS 操作授权，并只允许对审核专用角色执行 AssumeRole。微信使用已登记的固定出口 IP。目标环境需验收 SCF 的上下文字段、STS 信任关系和实际凭据时效、目标 Linux 上的原生加载、两图并发峰值及数据库事务取消。 [运行角色权限](../media-cos/README.md#桶与权限) · [云资源交付](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#部署和管理员手动清单)

### 管理员启用 COS 巡检

巡检默认关闭。审核、索引清理及留存回收可以继续使用原有配置。巡检配置要求两个环境变量同时有效。

| 变量                                  | 配置要求                                                                                                                                                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MEDIA_INSPECTION_EXCLUSIVE_BUCKET`   | 管理员确认归属于该 AppID 和环境的私有桶完整名，必须与 `COS_BUCKET` 完全一致。                                                                                                                                                       |
| `MEDIA_INSPECTION_EXCLUSIVE_PREFIXES` | 管理员确认独占的完整前缀。仅接受 `community-media/staging/`、`community-media/sealed/`、`community-media/derived/` 中的一项或多项，以英文逗号分隔，每项保留末尾斜线。空值、空项、额外空白、重复项或未知前缀都会关闭本次装配的巡检。 |

1. 核对目标 AppID、CloudBase 环境、完整桶名、地域和所有已登记的写入方。对照 COS 桶策略、各环境部署配置、迁移任务与历史对象清单，确认申请前缀由该作用域独占，里面的对象均受同一环境媒体登记保护。发现生产、测试、其他 App 或历史迁移仍共用前缀时，保持巡检关闭，先隔离资源并核清已有对象。列举成功只验证访问权限，归属由管理员核对。
2. 仅向定时函数运行角色授予指定私有桶上 HTTPS 的 `name/cos:GetBucket`（List Objects）。在桶级授权使用 `string_equal` 条件 `cos:prefix`，仅允许拟启用前缀的 URL 编码精确值，分别为 `community-media%2Fstaging%2F`、`community-media%2Fsealed%2F`、`community-media%2Fderived%2F`。仅配置所需值，检查所有有效角色和桶策略的合并结果。验证指定前缀可列举，无前缀、父前缀、未选同级前缀及其他桶均被拒绝。审核专用角色的列桶请求也应被拒绝。 [GET Bucket（List Objects）](https://cloud.tencent.com/document/product/436/7734) · [COS 条件键及示例](https://cloud.tencent.com/document/practice/436/71307)
3. 在获授权的隔离环境用合成媒体键验收。确认客户端及非维护角色无法读取或写入游标。用两次并发推进同一旧版本验证仅一个成功，验证终页回首屏、回执丢失后按持久状态恢复，以及页中途超时后重放。确认孤儿登记与删除分离，宽限至少 24 小时且删除前重新核验。检查定时日志只出现计数与脱敏诊断。验收通过并核定正式环境归属和权限后，由管理员写入上述两个环境变量。清空前缀配置即可停扫并保留已有游标。

## 本地验收与打包

用 Node.js `24.11.1` 运行命令。测试覆盖真实 Sharp、本地事务、COS、STS、微信替身和 CloudBase SDK 环回 HTTP 取消，游标用例还验证并发写入、终页、未知结果、重放和预算。构建命令安装 Linux x64 glibc 所需的锁定依赖，生成 `precision_maintenance.zip`。包内含 `index.js`、维护模块、独立 `sanitize.mjs` 子进程及 Node SDK、COS SDK、Sharp 和原生 libvips。

```sh
npm ci --prefix server/adapters/cloudbase/media-cos --ignore-scripts
npm ci --prefix server/adapters/cloudbase/media-processing --include=optional --ignore-scripts
(cd server/adapters/cloudbase/media-maintenance/runtime && npm ci --include=optional --ignore-scripts)
node --test tests/cloud-media-maintenance/*.test.ts
node server/adapters/cloudbase/media-maintenance/build.mjs /path/to/local-output
```

将 ZIP 解压到临时目录，使用其中的锁文件安装当前主机依赖，再运行包入口和净化子进程冒烟。包入口使用本地替身验证未配置、无效配置和有效配置下的巡检行为。Linux x64 glibc 目标主机可直接使用包内依赖。将目录用于后续 CLI 接线时，保持 ZIP 根中的各文件和 `node_modules` 结构。

```sh
node --permission --allow-fs-read='*' --allow-child-process --allow-addons tests/cloud-media-maintenance/package-smoke.mjs /path/to/unpacked-runtime
```
