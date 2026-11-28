# 微信媒体审核回调

`createWechatMediaCallbackHandler({ appId, token, encodingAESKey, inbox, now })` 返回 Node HTTP 请求处理函数。回调路径为 `wechatMediaCallbackPath`（`/wechat/message`）。`appId` 由服务端注入正式小程序 AppID，`now` 返回服务端 Unix 毫秒。GET 验证后回显 query 解码得到的 `echostr`。POST 验证 `msg_signature`、AES 消息和尾部 AppID，并校验媒体事件内的 `appid`。合法的其他推送直接返回 `200 success`。 [微信消息推送协议](https://developers.weixin.qq.com/miniprogram/dev/framework/server-ability/message-push.html) · [微信媒体审核 V2](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync.html)

请求目标最多 4 KiB，`echostr` 最多 512 字节，POST 请求体最多 64 KiB。接受 UTF-8 JSON 安全模式信封，仅包含 `Encrypt` 和可选的 `ToUserName`。如果发送 `encrypt_type`，其值应为 `aes`。时间戳和 nonce 以原始十进制字符串参与签名，不设置消息新鲜度窗口，以便微信延迟投递和重试。400 表示消息结构无效，401 表示验签或接收方校验失败，413 表示请求体超限，415 表示媒体类型或编码不受支持，503 表示可重试的处理失败。响应正文固定，验签成功的 GET 回显除外。

## 收件事务

- `MediaReviewInbox.transaction` 针对确定键提供可串行化的读、首次插入与冲突更新。`get` 读取同一事务的记录。`insert` 使用主键唯一约束且必须禁止覆盖。`markConflict` 在同一条记录内设置 `state='conflict'` 和 `conflict`，保留首次结果及时间。事务回滚时两类写入均不可见。`transaction` 仅在提交确认后兑现，暂态错误或提交结果未知须抛出。HTTP 收到错误时返回 503，后续重试会读取已提交记录。
- `mediaReviewInboxId(appId, traceId)` 是 `moderation_inbox` 拟用 `_id`。首次收件存入 `pending`，立即可领取，`purgeAtMs` 从首次收到起计 48 小时。事务无需读取 `moderation_traces`，因此允许先收件再绑定。相同规范化结果只确认，不更新时间。同键出现不同的版本、错误码或有效建议时，首次分歧一经提交即保持冲突状态。
- 只有 V2 无错误时才保留已知建议。其他版本、平台错误和未知建议统一以 `suggest: null` 表示。摘要保留对应版本和错误码。存储字段不含原始回调、OpenID、明细或内部对象键。此模块不产生日志。

## 后续接入

1. 给 V1（SCF）Web 包添加可执行的 `scf_bootstrap`，在 `0.0.0.0:9000` 监听原生 HTTP。网关按原路径转交 `/wechat/message` 的 GET 和 POST。部署注入 `WX_APPID`、`WX_CALLBACK_TOKEN`、`WX_CALLBACK_AES_KEY` 与独立 CloudBase SDK 凭据，配置请求和事务超时，并关闭网关对回调 query 和正文的采集。 [CloudBase V1 后端](https://docs.cloudbase.net/cloud-function/v2) · [SCF 启动文件](https://cloud.tencent.com/document/product/583/56126)
2. 实现 `moderation_inbox` 事务适配和到期清理，按 `(state,nextRunAtMs,_id)` 领取及 `(purgeAtMs,_id)` 清理。维护入口按 `(appId,traceId)` 关联映射，在同一事务内复核冲突、当前版本、图片摘要和 attempt，再决定推进。孤儿收件等待映射，冲突收件暂停推进并触发脱敏告警。 [云交付契约](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图)
3. 在正式环境验证 HTTPS 转发、微信安全模式与 JSON 设置、真实 GET 验证及 V2 媒体推送，并用真实事务验证并发、回滚和微信重试。

本地使用 `node --test tests/cloud-media-http/*.test.ts`。用例只访问本机 HTTP 服务，使用微信文档调试向量、固定测试密钥与密文以及内存事务替身。
