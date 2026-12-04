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
- **THEN** 客户端接受该批次，并按直链协议测量：`Range` 分段、每段只接受 `206`，URL 上不带 `?size=`。协议只由 `source` 决定，与主机名、路径形状无关。

#### Scenario: 下载源缺失或不合形

- **WHEN** 响应没有 `download`，或 `download.url` 不是 https、带 query（如 `?size=1`）、带 fragment、带凭据、指向裸 origin，或 `download.source` 缺失、不是 `direct`/`node`、大小写不符（如 `DIRECT`）、或取旧供应商值（如 `tuna`、`apple`）或其它白名单外的值，或 `download` 夹带 `url`/`source` 以外的键
- **THEN** 整批按坏响应拒收，本轮不发起任何探测或吞吐请求。

#### Scenario: 直链故障不做运行时回退

- **WHEN** 本轮下载源返回错误、跳转或一个字节都没读到
- **THEN** 该方向没有读数，本轮按失败或部分失败收敛；客户端不换下载源、不退回候选、不重试另一台机器。

### Requirement: 下行按来源分派，单连接有界采样

下行 MUST 按 `download.source` 分派为两条互不共用的请求形状，且都只用一条连接：

- `direct` 直链 MUST 按固定段长的 `Range: bytes=<start>-<end>` 逐段请求、单连接顺序推进；每段 MUST 只接受 `206`（`416` 表示到文件尾），段间累计字节。
- `node` 节点 MUST 用一次请求按剩余预算的 `?size=<N>` 精确下发，接受 `200`。
- 两类来源都 MUST NOT 并发多连接：实测两端单连接已打满线路，多连接不提高读数、只把流量成倍放大。
- 结束判据 MUST 只由 `limits.deadlineMs` 与 `limits.maxBytes` 给出，MUST NOT 依赖 `content-length` 或 `success`/`complete` 到达。
- 到点或达预算 MUST 用已读字节结算并中止在途请求；迟到分块 MUST NOT 改写已封存结果。
- 直链请求 MUST 带显式 `User-Agent`：实测部分直链主机对无 UA 请求回 403。

#### Scenario: 直链按 Range 分段读取

- **WHEN** 下载源为 `direct`，客户端逐段发送 `Range` 请求
- **THEN** 每段回 `206` 时该段字节计入样本并继续下一段；回非 `206` 的段不计入样本（`416` 按源已读完结算已完成的段）；到点或达预算即结算并中止在途段。

#### Scenario: 节点按 size 一次下发

- **WHEN** 下载源为 `node`，客户端按剩余预算发一次带 `?size=<N>` 的请求
- **THEN** 只接受 `200`；分块与正文按预算累计，到达预算或到点即结算并中止；八字节存活标记、非 `200` 不构成读数。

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
