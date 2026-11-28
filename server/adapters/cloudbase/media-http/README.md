# 微信媒体审核回调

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

构建可接收可选的输出目录参数，默认产物为 `server/adapters/cloudbase/dist/precision_media_http.zip`。构建用锁文件安装 Linux x64 运行时依赖，将 `scf_bootstrap`（模式 `0755`）、`index.js`、运行时清单及依赖放在 ZIP 根目录。文件顺序、权限和时间戳固定，同一构建工具链可复现 ZIP。包测试解压 ZIP，以同一 `scf_bootstrap` 启动原生 HTTP 服务。本地测试通过 `PRECISION_MEDIA_HTTP_NODE` 指向本机的 Node 24.11.1，锁定 SDK 的请求由本地事务替身接管。常规回调用例可独立执行 `node --test tests/cloud-media-http/callback.test.ts`。

## 管理员配置

1. 在目标环境创建 `moderation_inbox`，保留内置唯一 `_id`，建立 `(state,nextRunAtMs,_id)` 和 `(purgeAtMs,_id)` 升序组合索引，客户端数据库规则关闭读写。为 HTTP 函数使用独立 CAM 凭据，将 `tcb:RunTransaction`、`tcb:QueryDocument`、`tcb:InsertDocument`、`tcb:UpdateDocument` 限定在目标环境。 [CloudBase 环境级访问控制](https://docs.cloudbase.net/cam/access-manage)
2. 创建 `precision_media_http` 为 V1（SCF）Web 函数，运行时选 `Nodejs24.11`，上传 ZIP 并关闭在线安装依赖（`installDependency: false`）。SCF 启动文件使用 `/var/lang/node24/bin/node` 在 `0.0.0.0:9000` 监听。部署环境配置 `WX_APPID`、`CLOUDBASE_ENV`，由密钥持有人向该函数注入 `WX_CALLBACK_TOKEN`、`WX_CALLBACK_AES_KEY`、`MEDIA_HTTP_SECRET_ID` 和 `MEDIA_HTTP_SECRET_KEY`。后两项作为 `secretId` 和 `secretKey` 显式传给 SDK。客户端云函数调用规则设 `invoke:false`。 [SCF Web 函数配置](https://docs.cloudbase.net/cli-v1/functions/configs) · [SCF 运行时路径](https://docs.cloudbase.net/cloud-function/runtime-support) · [Web 函数显式鉴权](https://docs.cloudbase.net/cloud-function/resource-integration/cloudbase)
3. 在正式 HTTPS 网关对微信开放 `/wechat/message`，按原路径转发 GET、POST 及查询串和请求体。将 SCF 执行和网关上游的超时均设为 15 秒作为联调初值，覆盖 Node 接收请求与事务等待的时间。关闭共享缓存和网关日志对 query、正文、Authorization 和 IP 的采集。函数应用只返回固定错误正文，启动失败只输出固定文本。收件仅存表中列出的字段。
4. 在微信小程序管理后台配置同一 HTTPS URL、Token 和 EncodingAESKey，选择安全模式和 JSON。用真实 GET 和 V2 图片回调验证 HTTPS、CAM 授权、并发写入、事务回滚和微信重投，并记录脱敏结果。
