# Spec Delta

## ADDED Requirements

### Requirement: 下载源的所属层级与校验

客户端 SHALL 把下载源当作与 `candidates` 同级的批次级事实：一个响应只有一个下载源，候选不携带下载端点。

- `download` MUST 位于响应顶层，只含 `url` 与 `source` 两个键；缺失、非对象或夹带其它键 MUST 整批拒收。
- `download.url` MUST 是绝对 https 地址，MUST NOT 带 query 或 fragment，MUST 指向文件路径。
- `download.source` MUST 取 `direct` 或 `node`（区分大小写）；缺失、大小写不符或白名单以外的值 MUST 整批拒收。
- 候选上的 `downloadUrl` MUST NOT 参与解析，残留不改变行为。
- 客户端 MUST 按 `download.source` 分派协议，MUST NOT 靠主机名或 URL 形状猜来源。
- 上传端点仍按候选下发，MUST 与 socket 同主机同端口、路径固定 `/upload`；下载源 MUST NOT 参与这条同源检查，也不得由 `socketUrl` 推导。

#### Scenario: 批次级下载源被接受

- **WHEN** 响应顶层带 `download: { url: "https://files.example.invalid/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso", source: "direct" }`，候选只声明 `socketUrl` 与 `uploadUrl`
- **THEN** 客户端接受该批次，把 `download` 作为本轮唯一下载源与协议分派依据，且候选上不产生任何下载端点字段。

#### Scenario: 直链下行源被接受

- **WHEN** 响应顶层带 `download: { url: "https://direct.example.invalid/firmware/ios.ipsw", source: "direct" }`，其中地址落在与节点不同的另一台主机上
- **THEN** 客户端接受该批次，并按直链协议测量：`Range` 分段、每段只接受 `206`，URL 上不带 `?size=`。协议只由 `source` 决定，与主机名、路径形状无关。`direct` 是「外部文件直链」这一种取数方式，不是某个供应商或某台主机：地址只取响应下发的 `url`，客户端不含任何具体域名，换 CDN 或厂商只改部署配置。

#### Scenario: 下载源缺失或不合形

- **WHEN** 响应没有 `download`，或 `download.url` 不是 https、带 query（如 `?size=1`）、带 fragment、带凭据、指向裸 origin，或 `download.source` 缺失、不是 `direct`/`node`、大小写不符（如 `DIRECT`）、或取已下线的历史供应商值（如 `tuna`、`apple`）或其它白名单外的值，或 `download` 夹带 `url`/`source` 以外的键
- **THEN** 整批按坏响应拒收，本轮不发起任何探测或吞吐请求。合法取值只有 `direct` 与 `node`；`tuna`、`apple` 一类旧供应商名属于历史值，不保留别名或兼容分支。

#### Scenario: 直链故障不做运行时回退

- **WHEN** 本轮下载源返回错误、跳转或一个字节都没读到
- **THEN** 该方向没有读数，本轮按失败或部分失败收敛；客户端不换下载源、不退回候选、不重试另一台机器。

### Requirement: 下行按来源分派，单连接有界采样

下行 MUST 按 `download.source` 分派为两条互不共用的请求形状，且都只用一条连接：

- `direct` 直链 MUST 按 `Range` 分段请求、单连接顺序推进，段间首尾相接；每段只接受 `206`（`416` 表示到文件尾），段长 MUST 自适应而非固定值。
- `node` 节点 MUST 按 `?size=<N>` 分段串行下发、段间累计字节：首段取节点最小下发正文，后续段长按本段实测速率与剩余窗口估算；每段 MUST 只接受 `200`。
- 节点 MUST NOT 依赖 `onChunkReceived`，结算只用已完整返回的段；MUST NOT 用一次 `?size=<剩余预算>` 请求下发。
- 两类来源都 MUST NOT 并发多连接。
- 结束判据 MUST 只由截止时间与字节预算给出，MUST NOT 依赖 `content-length` 或 `success` 到达；到点或达预算用已读字节结算并中止在途请求。
- 直链请求 MUST 带显式 `User-Agent`。

#### Scenario: 直链按 Range 分段读取

- **WHEN** 下载源为 `direct`，客户端逐段发送 `Range` 请求
- **THEN** 每段回 `206` 时该段字节计入样本并继续下一段；回非 `206` 的段不计入样本（`416` 按源已读完结算已完成的段）；到点或达预算即结算并中止在途段。直链的「已读字节」含已完成段与在途分块，节点只含已完整返回的段。

#### Scenario: 直链段长随宿主行为自适应

- **WHEN** 首个探测段结束时客户端已观察到宿主在传输中回调分块
- **THEN** 后续段长取上限，一个 10 秒窗口通常只发两段，不再每段重连十余次。
- **WHEN** 首段结束时客户端从未收到分块回调（字节只随 `success` 到达）
- **THEN** 后续段长按剩余窗口的比例估算并留出完成余量，使每段都能在到点前返回；否则到点时未完成的段会被整段丢弃。

#### Scenario: 直链文件在窗口内被读完

部署方选择直链时 SHOULD 让文件大于 1 GB，更好的是不小于「目标带宽 × 10 秒」的窗口量（千兆约 1.25 GB、万兆约 12.5 GB）。这只是部署建议，客户端 MUST NOT 把它当硬约束拒绝候选。

- **WHEN** 直链文件小到在测量窗口结束前就被读尽，或剩余字节少于一个探测段
- **THEN** 客户端按已读字节与实测耗时结算该方向，不因文件读尽而失败、也不无限重试；读数反映的是这段短窗口，可能高于线路真实能力。客户端 MUST NOT 为此改动段长、换源或延长窗口。文件小于首段（1 MiB）时该方向无读数。
- **WHEN** 下载源为 `node`
- **THEN** 文件大小无关：字节由节点按 `?size=` 现生成，不受上述建议约束。

#### Scenario: 节点按 size 分段串行下发

- **WHEN** 下载源为 `node`，客户端按剩余预算发首段 `?size=<N>` 请求（首段取节点最小下发正文 10 MiB，后续段长按本段实测速率与剩余窗口估算，钳在 `[10 MiB, 64 MiB]`）
- **THEN** 只接受 `200`；该段 `success` 返回后字节计入样本，并按实测速率重估下一段继续发送，而不是等一次超长响应结束。
- **WHEN** 到点时最后一段仍未返回
- **THEN** 只结算已完整返回的段并中止在途请求，不因末段未完成而丢弃已有读数；一个完整段都没有才算无读数。
- **WHEN** 某段正文是八字节 `download` 存活标记或状态码非 `200`
- **THEN** 该段不构成样本：已完整返回的段仍可结算，首段就命中则无读数。
- **WHEN** 下行速率不足以在窗口内完成首段 10 MiB（低于约 8.4 Mbps）
- **THEN** 该方向无读数。节点忽略 `Range`、无法部分读取，这是节点协议本身的边界，客户端 MUST NOT 为此改段长、换源或延长窗口。
- **WHEN** 客户端用一次 `?size=<剩余预算>` 请求下发（例如 10 GB 预算）
- **THEN** 该正文在窗口内不会结束，方向和缓冲区都拿不到读数，因此不得这样实现。

#### Scenario: 先达到字节预算

- **WHEN** 下载源比预算快，窗口还没到就已经读满方向字节上限
- **THEN** 立即按上限结算并中止在途请求，`limited` 标为该方向因达上限提前结束。

#### Scenario: 无 User-Agent 的请求被直链主机拒绝

- **WHEN** 请求不带 `User-Agent`
- **THEN** 该段按失败处理，不得据此产出下载读数（实测直链主机返回 403）。

### Requirement: 端点指纹与本轮下载源的绑定

端点指纹 MUST 只覆盖 socket 与 upload 端点。下载源 MUST 随本轮身份（`RoundIdentity.download`）下达并被方向事实间接绑定：同一轮的所有方向读数都带同一组 `snapshotVersion`、`endpointFingerprint`、`measurementRound`，其中后两者由本批响应算出。

- 更换下载源 MUST NOT 改变同一节点的端点指纹。
- 适配器 MUST NOT 从候选或 `socketUrl` 推导下载源。

#### Scenario: 指纹不随下载源变化

- **WHEN** 同一节点在两批响应中配到不同的下载源
- **THEN** 两批的 `endpointFingerprint` 相同，差异只体现在 `RoundIdentity.download`。

#### Scenario: 下载事实与本轮绑定

- **WHEN** 下载方向结算并产出事实
- **THEN** 事实携带本轮 `snapshotVersion`、`endpointFingerprint`、`measurementRound`，与候选层、轮次层的同轮校验一致；下载源本身不写进成绩记录。
