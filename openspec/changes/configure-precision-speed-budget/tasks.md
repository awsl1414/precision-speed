# Tasks

## 1. 预算来源与 DTO

- [x] 1.1 `candidate-dto-v1.ts` 的时间上限从写死的 6000 改为宿主可观测上界 60000 ms，字节上限 8 GiB，超界整条拒绝。
- [x] 1.2 删除 `candidate-measurement.ts` 的 `NETWORK_MAX_BYTES` 与 `profile` 参数，统一以 Hub `budget` 为准；同步删除 `home/v1-round.ts` 的 `profile` 传参。
- [x] 1.3 补 DTO 用例：10 秒 / 1 GiB / 100 MiB 被接受且不截断；上界内其它配置被接受；超界拒绝。

## 2. 结束条件与 limited

- [x] 2.1 下载到点用窗口内已收字节与末块时间结算，窗口外分块不计入。
- [x] 2.2 上传改为固定长度分段 POST（默认 8 MiB，可注入），到点用已完成段回执之和结算，在途段中止。
- [x] 2.3 `limited` 改为「该方向达到字节上限」；时间到不算 limited，也不算 timeout。
- [x] 2.4 候选层为宿主回调留兜底宽限，只有零字节（零段）才判无响应。
- [x] 2.5 更新既有「到点判 timeout」用例，新增两个方向四种结束组合与分段内存行为的用例。

## 3. 实测与文档

- [x] 3.1 实测节点 `?size=` 行为：1 GiB 请求返回 `Content-Length: 1073741824` 并按行速流式，到点中止有效。
- [x] 3.2 实测分段上传：12 段 8 MiB 加 1 段 4 MiB 的回执之和等于单段 100 MiB 的 `upload size:104857600`。
- [x] 3.3 更新 `docs/product/precision-speed.md`、`src/features/speed-test/CANDIDATE-CORE.md`，删除 6 秒 / 12 MiB 表述。
- [ ] 3.4 真机（iOS/Android 关闭调试）按新预算复验两个方向与四种结束组合，单列证据。
