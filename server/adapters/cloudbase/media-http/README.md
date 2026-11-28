# 媒体 HTTP 函数

## 私有图片下载

小程序用 `GET /v1/community/image/{imageId}/{variant}` 下载图片，其中 `variant` 为 `full` 或 `thumb`。请求只接受原样路径及单个 `Authorization: Bearer <token>`，凭证为签发的 32 字节随机值经无填充 Base64URL 编码。路径、方法、凭证或当次权限不符合时返回 404。服务会重新检查授权的帖子版本、图片引用、派生对象及当前可见性；作者和举报视图还核对会话与归属，举报视图额外核对维护者角色、举报目标和案件保留时间。删帖、下架或修订后，原有凭证无法继续读取已撤销的内容。 [云交付契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图)

图片授权复用 CloudBase 媒体持久化的记录校验。`@cloudbase/node-sdk@4.2.1` 以 `runTransaction(work, 0)` 发起事务，用同一个 `transactionId` 对各集合按主键读。SDK 处理文档扩展 JSON，事务中的 `doc(id).get()` 返回单文档 `{ data }`。`DOCUMENT_NOT_FOUND` 视为文档缺失。事务只有点读，仍按 SDK 协议确认提交以结束同一快照。授权错误或事务失败时 SDK 回滚，图片读取等待事务最多 4 秒。后续请求重新建立快照，下载已经到达设备的字节无法撤回。 [CloudBase 快照隔离](https://docs.cloudbase.net/database/transaction) · [SDK 网关语义](https://docs.cloudbase.net/api-reference/webv3/database)

只有事务确认授权后，才用 `cos-nodejs-sdk-v5@3.0.0` 给指定私有桶的 `community-media/derived/` 对象签发服务端 GET 请求。代理在 5 秒时限内读取并核对 MIME、内容编码、声明大小及实际字节数，最大 5 MiB。200 仅返回核验后的 `image/jpeg` 或 `image/png` 和准确的 `Content-Length`；配置、数据库或 COS 暂时不可用返回 503。响应均使用 `Cache-Control: private, no-store` 和 `X-Content-Type-Options: nosniff`。COS 请求拒绝重定向，应用不会转发上游响应头或诊断。 [COS 读取适配](../media-cos/README.md)

## 微信媒体审核回调

`createWechatMediaCallbackHandler({ appId, token, encodingAESKey, inbox, now })` 返回 Node HTTP 请求处理函数。回调路径为 `wechatMediaCallbackPath`（`/wechat/message`）。`appId` 由服务端注入正式小程序 AppID，`now` 返回服务端 Unix 毫秒。GET 验证后回显 query 解码得到的 `echostr`。POST 验证 `msg_signature`、AES 消息和尾部 AppID，并校验媒体事件内的 `appid`。合法的其他推送直接返回 `200 success`。 [微信消息推送协议](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html) · [微信媒体审核 V2](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync.html)

请求目标最多 4 KiB，`echostr` 最多 512 字节，POST 请求体最多 64 KiB。接受 UTF-8 JSON 安全模式信封，仅包含 `Encrypt` 和可选的 `ToUserName`。如果发送 `encrypt_type`，其值应为 `aes`。时间戳和 nonce 以原始十进制字符串参与签名，不设置消息新鲜度窗口，以便微信延迟投递和重试。400 表示消息结构无效，401 表示验签或接收方校验失败，413 表示请求体超限，415 表示媒体类型或编码不受支持，503 表示可重试的处理失败。响应正文固定，验签成功的 GET 回显除外。

## 收件事务

`@cloudbase/node-sdk@4.2.1`（锁定的 `@cloudbase/js-sdk@3.10.4`）通过 `runTransaction(work, 0)` 在同一事务中按主键读取、用 `doc(id).create(entry)` 插入或用 `doc(id).update(...)` 限定更新冲突字段。确定主键由 CloudBase 唯一约束保护。缺少文档时插入，缺少集合或操作失败时返回 503。SDK 确认提交后 HTTP 才返回 `success`。事务失败、提交结果未知及争用交由微信重投，重投读取已提交记录。SDK 单请求超时为 1.5 秒，回调等待整个事务最多 4 秒，Node HTTP 头和请求接收的超时均为 5 秒。超过事务等待时间时，已发出的提交仍可能完成。 [CloudBase 事务](https://docs.cloudbase.net/database/transaction) · [SDK 事务接口](https://docs.cloudbase.net/api-reference/webv3/database#runtransaction) · [CloudBase 文档数据库错误码](https://docs.cloudbase.net/en/http-api/nosql/nosql-restful-api)

`moderation_inbox` 字段供维护任务消费。所有时间使用 UTC Unix 整毫秒。

| 字段                                       | 含义                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `_id`                                      | `mediaReviewInboxId(appId, traceId)`，确定的 SHA-256 十六进制主键。                                                      |
| `appId`、`traceId`                         | 小程序和微信审核 trace，供消费者关联 `moderation_traces`。回调可在映射写入前入箱。                                       |
| `result`                                   | 首次规范化结果 `{version,errorCode,suggest}`。仅 V2 无错误时可为 `pass`、`review` 或 `risky`，其余 `suggest` 为 `null`。 |
| `state`                                    | 首次收件为 `pending`，同键异结果变为 `conflict`。维护任务对冲突暂停推进并发出脱敏告警。                                  |
| `receivedAtMs`、`nextRunAtMs`、`purgeAtMs` | 首次接收时间、初始可领取时间（与接收相同）和到期时间（首次接收后 48 小时）。重复和冲突回调均保留这些时间。               |
| `conflict`                                 | 首次分歧的 `{result,receivedAtMs}`，随冲突状态一同提交。后续回调保留首次结果与首次冲突。                                 |

维护入口按 `(state,nextRunAtMs,_id)` 领取、按 `(purgeAtMs,_id)` 清理，关联映射后在推进事务中复核冲突、当前版本、资产摘要和 attempt。 [云交付契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图)

## 构建与本地验收

安装仓库锁定的构建依赖后，从仓库根目录运行以下命令。构建用当前仓库支持的 Node.js，包测试用实际 Node.js 24.11.1。

```sh
node server/adapters/cloudbase/media-http/build.mjs
MEDIA_HTTP_TEST_ARCHIVE=server/adapters/cloudbase/dist/precision_media_http.zip \
  node --test tests/cloud-media-http/*.test.ts
```

构建可接收可选的输出目录参数，默认产物为 `server/adapters/cloudbase/dist/precision_media_http.zip`。构建用锁文件安装 Linux x64 glibc 运行时依赖，将 `scf_bootstrap`（模式 `0755`）、`index.js`、运行时清单及依赖放在 ZIP 根目录。文件顺序、权限和时间戳固定，同一构建工具链可复现 ZIP。包测试解压 ZIP，以同一 `scf_bootstrap` 启动原生 HTTP 服务。本地测试通过 `PRECISION_MEDIA_HTTP_NODE` 指向本机的 Node 24.11.1，用内置 `fetch` 的传输替身验证两个锁定 SDK，覆盖 CloudBase 点读、扩展 JSON 解码、提交及回滚和 COS 请求签名。常规回调用例可独立执行 `node --test tests/cloud-media-http/callback.test.ts`。

## 管理员配置

1. 按云交付契约创建授权依赖的 `image_grants`、`posts`、`sessions`、`maintainers`、`reports`、`report_cases`、`media_assets`、`media_objects` 和回调收件箱 `moderation_inbox`。保留内置唯一 `_id`。为收件箱建立 `(state,nextRunAtMs,_id)` 和 `(purgeAtMs,_id)` 升序组合索引，客户端数据库规则关闭读写。
2. 为 HTTP 函数使用独立 CAM 凭据，将 `tcb:RunTransaction`、`tcb:QueryDocument`、`tcb:InsertDocument`、`tcb:UpdateDocument` 限定在目标环境。图片路径仅需前两个动作，收件使用后两个写入动作。按目标环境支持的授权粒度收窄收件的写入范围，验收环境应核实 CAM 是否可进一步限定到集合。私有 COS 桶仅授权 `name/cos:GetObject`，资源限具体桶的 `community-media/derived/*`，保持 HTTPS 约束。 [CloudBase 环境级访问控制](https://docs.cloudbase.net/cam/access-manage) · [COS 下载权限](https://cloud.tencent.com/document/product/436/31923#下载对象)
3. 创建 `precision_media_http` 为 V1（SCF）Web 函数，运行时选 `Nodejs24.11`，上传 ZIP 并关闭在线安装依赖（`installDependency: false`）。SCF 启动文件使用 `/var/lang/node24/bin/node` 在 `0.0.0.0:9000` 监听。配置 `WX_APPID`、`CLOUDBASE_ENV`、`COS_BUCKET`（完整 `BucketName-APPID`）、`COS_REGION`、`MEDIA_ORIGIN`（与业务签发一致的 HTTPS 源）。由密钥持有人注入 `WX_CALLBACK_TOKEN`、`WX_CALLBACK_AES_KEY`、`MEDIA_HTTP_SECRET_ID` 和 `MEDIA_HTTP_SECRET_KEY`。后两项显式传给两个 SDK。COS 或网关源配置缺失或无效时，图片请求暂不可用，微信仍可收件。客户端云函数调用规则设 `invoke:false`。 [SCF Web 函数配置](https://docs.cloudbase.net/cli-v1/functions/configs) · [SCF 运行时路径](https://docs.cloudbase.net/cloud-function/runtime-support) · [Web 函数显式鉴权](https://docs.cloudbase.net/cloud-function/resource-integration/cloudbase)
4. 在正式 HTTPS 网关挂载 `/wechat/message` 和 `/v1/community/image/{imageId}/{variant}`。微信回调原样转发 GET、POST、查询串和请求体，下载原样转发 GET 路径和 `Authorization`，保持响应状态、MIME 和缓存头。禁用路径改写、共享缓存和重定向，关闭日志中 query、正文、Authorization、签名地址和 IP 的采集。将网关上游和 SCF 执行超时均设为 15 秒作为联调初值。在小程序后台登记网关为 `downloadFile` 合法域名，配置消息推送 URL、Token 和 EncodingAESKey，选择安全模式和 JSON。
5. 在目标环境验证微信真实 GET 和 V2 回调、收件重投和回滚、云数据库事务权限、COS 非净化前缀及写权限拒绝，以及两账号、角色撤回、删帖和下架后的下载行为。记录脱敏结果。
