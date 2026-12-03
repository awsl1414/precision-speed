# Proposal

## Why

用户裁定（T115）：下载源提升到响应级，与 `candidates` 同级。此前每条候选各自声明 `downloadUrl`。这有两个问题：

1. 下载本来就不是节点能力。测速节点只提供 WSS 延迟回显与 `/upload`；下载实测走的是运维选的镜像（默认 TUNA）。把镜像地址挂在候选上，等于把一件批次级配置重复下发 N 次，还诱导客户端在镜像与节点之间做运行时拼装和回退。
2. 运行时回退必然要写「候选有 downloadUrl 就用它，没有就用批次级」这类双路径。用户明确要求：镜像挂了本轮就是失败，运维改配置后恢复，客户端不做回退。

Hub 侧 T114 已把候选上的 `downloadUrl` 删除，改在响应顶层下发 `download: { url }`；`download_source: tuna | node` 是运维配置，客户端不感知，只按收到的 URL 下载。上传仍走候选的 `uploadUrl`，不变。

## What Changes

- DTO（`src/platform/speed-test/candidate-dto-v1.ts`）：新增批次级 `download: { url }` 解析与校验，删除候选级 `downloadUrl` 解析。校验要求：必须是 https 绝对地址、无 query、无 fragment、路径指向一个文件；对象只允许 `url` 一个键；缺失或不合形即整批拒绝，不留兼容分支。
- 契约（`src/features/speed-test/candidate-round-contract.ts`）：`CandidateBatch` 新增 `download: CandidateEndpoint`；`RoundCandidate` 删除 `download`；`RoundIdentity` 改为 `RoundBinding`（三个绑定令牌）+ `download`，让下载源随本轮身份下达。
- 授权（`src/platform/wechat/measurement-adapter.ts`）：`hasSameAuthority()` 只检查 socket 与 upload 同主机同端口、路径分别为 `/ws` 与 `/upload`；下载源不参与同源检查（镜像与节点是两台不同主机）。删除 `DOWNLOAD_PATH`。`open()` 只按上传端点与同源检查判该候选有无吞吐能力。
- 下载实现：结束判据只由 `limits.deadlineMs` 与 `limits.maxBytes` 决定，不等 `success`/`complete`，不依赖 `?size=` 或 `content-length`。TUNA 忽略 `?size=` 回整个 2.9 GB 文件，读到预算或到点就停并用已读字节结算，同时 abort 全部在途连接。请求仍带 `size`/`r` 两个提示（节点按 `size` 决定回传量，`r` 让四条连接各自成为独立缓存键），但它们不参与边界判定。
- 下载请求显式带 `User-Agent`：TUNA 对没有 UA 的请求回 403（实测：无 UA → 403，任意 UA → 200 且仍忽略 `size`）。不依赖宿主默认 UA。
- 端点指纹：只覆盖 socket 与 upload。下载源随 `RoundIdentity.download` 绑定到本轮，不进入指纹，否则同一节点换镜像就会分裂成两组指纹。
- 文档与规格：`src/platform/speed-test/README.md`、`src/features/speed-test/CANDIDATE-CORE.md`、`docs/product/precision-speed.md`、`add-network-speed-test` 的规格与设计、`raise-candidate-batch-limit` 的规格。

不改 Hub 仓，不改 `SPEEDTEST_CN_V3_ADAPTER_ID` / `SPEEDTEST_CN_V3_METHOD_ID`。协调者依据 T114 裁决（已核对 Hub 侧代码）：令牌描述的是测量方法而不是下载源——延迟仍是 WSS 三次取最小值、下载仍是 HTTP 分片合计、上传仍是 `POST /upload` 定长分段，读数口径没变；换令牌会把同一方法的历史样本按 `(node, method)` 切成两组，让百分位统计凭空缩水。下载源是部署级配置（`download_source`），不是随成绩逐条变化的属性，不进入令牌。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- network-speed-test：下载源的所属层级与校验、下载的有界采样判据、端点指纹的覆盖范围。

## Impact

`src/features/speed-test/candidate-round-contract.ts`、`candidate-measurement.ts`、`home/v1-round.ts`、`src/platform/speed-test/{candidate-dto-v1,candidate-source-v1}.ts`、`src/platform/wechat/measurement-adapter.ts`；测试 `tests/speed-test-measurement/{fixture,adapter,candidate-dto,round-integration,live-progress,tuna-download-live}.test.ts`、`tests/speed-test/{candidate-batch-cap,candidate-core}.test.ts`、`tests/speed-test-home/{round-budget,live-reading,v1-clock-rollback,reporting-dispatch}.test.ts`。

## 未验证

- 微信宿主对 `responseType: 'arraybuffer' + enableChunked: true` 的**非 chunked**（带 `content-length`）响应是否回 `onChunkReceived`：TUNA 用 nginx 直接回 `content-length: 2918598656`，没有 `Transfer-Encoding: chunked`。若宿主只在 chunked 传输上回分块，宿主可能先缓冲再回调，本轮的截止中止就只能在宿主层生效，`effectiveBytes` 会变成 0（该方向判无读数）。需在目标基础库 + renderer 的真实 IDE/真机探测。
- `wx.request` 是否透传自定义 `user-agent` 头。
- 镜像 origin（`https://mirrors.tuna.tsinghua.edu.cn`）必须登记进小程序 `requestdomain`；本变更没有核对 AppID 配置。
- （已裁决，不再待确认）`speedtest-cn-v3` 是否仍适用于「下载源可切换」：协调者依 T114 回执确认继续使用该令牌，理由是读数口径未变、换令牌会切断历史样本分组；下载源属于部署级配置。因此本变更不动这两个常量。
- 冻结候选夹具（`fixture-v1.json`，sha256 `056e45b9…`）是 T2 时期的对账产物，不含批次级 `download`；带该夹具运行 `tests/speed-test/candidate-core.test.ts` 会按新契约整批拒绝，需要 Hub 侧重出对账夹具。
