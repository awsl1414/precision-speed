# Tasks

## 1. 契约与 DTO

- [x] 1.1 `candidate-round-contract.ts`：`CandidateBatch` 新增 `download: DownloadSource`（`CandidateEndpoint` 加 `source: 'direct' | 'node'`），`RoundCandidate` 删除 `download`；新增 `RoundBinding`（`snapshotVersion` / `endpointFingerprint` / `measurementRound`）与 `RoundIdentity extends RoundBinding { download }`，让下载源及其协议族随本轮身份下达而不是挂在候选上。
- [x] 1.2 `candidate-dto-v1.ts`：新增批次级 `download` 解析（只允许 `url` 与 `source` 两个键；`url` 为 https、无 query/fragment、必须有文件路径；`source` 取 `direct` 或 `node`），删除候选级 `downloadUrl` 解析与「成对出现」规则；上传端点仍可选，换主机或非 https 整条候选拒绝。
- [x] 1.3 `candidate-source-v1.ts`：把 `dto.download` 原样放进 `batch.download`，不做二次推导。
- [x] 1.4 契约用例：批次级 `download` 解析出 `url` 与 `source`；缺失、`null`、非对象、非 https、`wss`、带 query、带 fragment、带凭据、裸 origin、根路径、端口 0、缺少/未知/大小写不符的 `source`、夹带其它键共多种形态整批拒绝；候选缺 `downloadUrl` 不再报错（残留该字段也被忽略）。 [用例](../../../tests/speed-test-measurement/candidate-dto.test.ts)

## 2. 授权与下载实现

- [x] 2.1 `measurement-adapter.ts`：`hasSameAuthority()` 只检查 socket 与 upload 同主机同端口、路径 `/ws` 与 `/upload`；删除 `DOWNLOAD_PATH`。指纹改为只覆盖 socket 与 upload，下载源随 `identity.download` 绑定（换直链不改指纹）。
- [x] 2.2 `open()` 的整条失败条件改为「缺上传端点或 upload 不同源」；`download()` 改为从 `identity.download` 取 URL。
- [x] 2.3 下行按 `download.source` 分派、单连接：直链（`direct`）按自适应段长的 `Range` 逐段读取、每段只接受 `206`、段间累计字节，`416` 按源已读完结算；节点（`node`）用一次请求按剩余预算的 `?size=` 精确下发、接受 `200`。结束判据只由 `deadlineMs` 与 `maxBytes` 给出，不等 `success`/`complete`、不依赖 `content-length`。
- [x] 2.4 下载请求显式带 `User-Agent`：实测部分公开直链主机对没有 UA 的请求回 403（`curl`、node:https 带任意 UA → 200；不带 → 403）。
- [x] 2.5 单测：直链按 `Range` 分段、只接受 `206`、段间累计、达预算即停；非 `206`（首段即 200）判无读数；`416` 用已完成段结算；节点带 `?size=` 接受 `200`，八字节标记与非 `200` 失败；到点用已收字节结算并中止在途请求；取消后迟到回调不改写结果。 [用例](../../../tests/speed-test-measurement/adapter.test.ts)
- [x] 2.6 真实直链取证（`PS_DIRECT_LIVE=1` + `PS_DIRECT_LIVE_URL=<直链文件地址>`）：请求带 `Range`、URL 无 `?size=`，每段回 `206`，到点结算并中止在途段；另一条用例在 10 秒窗口下先到 64 MiB 预算即停。地址从环境注入，用例不写死任何主机名，探量从 `Content-Range` 取总字节数。 [用例](../../../tests/speed-test-measurement/direct-download-live.test.ts)

## 3. 回归与实测记录

- [x] 3.1 全部测试：`npm test` 553 → 556，通过 510 → 513，失败 0，跳过 43 → 45（新增两条默认跳过的网络取证用例）。
- [x] 3.2 `npm run typecheck`、`npm run lint`、`npm run spec` 全绿；`npm run lint` 保持 0 errors。
- [x] 3.3 两源实测数据（协调者同网络真机实测，`precision-speed/1.0` UA）：

| 源   | 协议                      | 单连接速率 | 4 连接聚合 | 结束方式                 |
| ---- | ------------------------- | ---------- | ---------- | ------------------------ |
| 直链 | `Range` 认、`?size=` 忽略 | 335 Mbps   | 334 Mbps   | 到点或达预算，`206` 分段 |
| 节点 | `?size=` 认、`Range` 忽略 | 354 Mbps   | 357 Mbps   | 到点或达预算，`200` 单次 |

两端单连接已打满线路，多连接无收益且把流量放大四倍，因此实现为单连接；`?size=` 不再发给直链，直链也不再共用节点的请求形状。

- [x] 3.4 直链 UA 门槛实测：node:https 不带 `User-Agent` → 403（15 346 B 错误页）；带 `curl/8.7.1`、`WeChat`、`precision-speed/1.0 (weapp)` → 200。

## 4. 文档与规格

- [x] 4.1 `src/platform/speed-test/README.md`：组合契约改为「候选只声明 socket 与 uploadUrl，下载源与本批候选同级」，写明零回退、截止判据、UA 门槛与 `requestdomain` 登记要求。
- [x] 4.2 `src/features/speed-test/CANDIDATE-CORE.md`：DTO 边界、适配器 `authorize`/`open`/`download` 的输入来源，以及「到点用已读字节结算」的口径。
- [x] 4.3 `docs/product/precision-speed.md`：测速测量段说明下载来自本轮下发的下载源及显式来源，直链按字节区间分段、节点按长度参数一次下发，两者单连接，结束判据为时间窗或流量上限。
- [x] 4.4 `add-network-speed-test` 的规格（`GET /download?size=N`、「吞吐的候选端点即 downloadUrl/uploadUrl」）与设计（三条端点同主机同端口）改为批次级下载源。`raise-candidate-batch-limit` 的规格措辞同步为「同站上传端点」。

## 5. 未验证

- [ ] 5.1 微信宿主对 `arraybuffer + enableChunked` 的非 chunked 响应是否回 `onChunkReceived`（实测的直链主机用 `content-length`，没有 `Transfer-Encoding: chunked`）。需要真实 IDE + 目标基础库 + renderer 探测；若不回分块，下载方向会在真机上无读数。
- [ ] 5.2 `wx.request` 是否透传自定义 `user-agent` 头。
- [ ] 5.3 直链 origin 必须登记进 `requestdomain`（本变更未核对 AppID 配置）。
- [x] 5.4 方法口径令牌：协调者依 T114 回执裁决继续使用 `speedtest-cn-v3`，不升 v4——令牌描述测量方法（WSS 三次取最小、HTTP 分片合计、定长分段上传）而非下载主机，换令牌会按 `(node, method)` 切断历史样本分组；下载源是部署级配置，不进入令牌。本变更不改 `SPEEDTEST_CN_V3_ADAPTER_ID` / `SPEEDTEST_CN_V3_METHOD_ID`。
- [ ] 5.5 冻结候选夹具（sha256 `056e45b9…`）不含批次级 `download`，带夹具运行 `tests/speed-test/candidate-core.test.ts` 会被新契约整批拒绝，需要 Hub 侧重出对账夹具。
- [x] 5.6 真实直链实例不再写死在用例里：先前用的校园镜像已实测不可用（按 Referer 封小程序域名、对反复请求大文件回 403），代码与文档不再把它当作可选项；实测与验收改用环境注入的任意公开大文件（认 `Range`、单文件大于 64 MiB 段长上限），换源只改配置。
