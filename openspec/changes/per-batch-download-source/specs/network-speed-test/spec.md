# Spec Delta

## ADDED Requirements

### Requirement: 下载源的所属层级与校验

客户端 SHALL 把下载源当作与 `candidates` 同级的批次级事实：一个响应只有一个下载源，一条候选也不携带下载端点。

- `download` MUST 存在于响应顶层，形状只含 `url` 一个键；缺失、不是对象、夹带其它键 MUST 整批按坏响应拒收。
- `download.url` MUST 是绝对 https 地址，MUST NOT 带 query 或 fragment，MUST 指向一个文件路径（裸 origin 或根路径不够）。
- 候选上的 `downloadUrl` MUST NOT 参与解析，残留该字段不改变任何行为。
- 客户端 MUST 只按收到的 URL 下载，MUST NOT 在「候选自带下载端点」与「批次级下载源」之间做运行时选择，MUST NOT 在镜像失败时回退到另一种源或节点。
- 上传端点仍按候选下发，MUST 与 socket 同主机同端口、路径固定为 `/upload`；下载源 MUST NOT 参与这条同源检查，也不得由 `socketUrl` 推导。

#### Scenario: 批次级下载源被接受

- **WHEN** 响应顶层带 `download: { url: "https://mirrors.tuna.tsinghua.edu.cn/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso" }`，候选只声明 `socketUrl` 与 `uploadUrl`
- **THEN** 客户端接受该批次，把 `download.url` 作为本轮唯一下载源，且候选上不产生任何下载端点字段。

#### Scenario: 下载源缺失或不合形

- **WHEN** 响应没有 `download`，或 `download.url` 不是 https、带 query（如 `?size=1`）、带 fragment、带凭据、指向裸 origin，或 `download` 夹带 `url` 以外的键
- **THEN** 整批按坏响应拒收，本轮不发起任何探测或吞吐请求。

#### Scenario: 镜像故障不做运行时回退

- **WHEN** 本轮下载源返回错误、跳转或一个字节都没读到
- **THEN** 该方向没有读数，本轮按失败或部分失败收敛；客户端不换下载源、不退回候选、不重试另一台机器。

### Requirement: 下载的有界采样只由截止时间与字节预算决定

下载的结束判据 MUST 只由 `limits.deadlineMs` 与 `limits.maxBytes` 给出，MUST NOT 依赖 `?size=` 参数、`content-length` 响应头或 `success`/`complete` 回调到达。

- 请求 MAY 继续携带 `size` 与 `r` 提示，但它们只作提示，MUST NOT 参与样本边界。
- 到点 MUST 用窗口内已读字节结算并中止**全部**在途连接；迟到分块 MUST NOT 改写已封存的结果。
- 达到字节预算 MUST 立即结算并中止在途连接。
- 下载请求 MUST 带显式 `User-Agent`：默认镜像（TUNA）对没有 UA 的请求回 403。

#### Scenario: 镜像忽略 size 提示

- **WHEN** 下载源忽略 `?size=` 并返回整个文件（实测 TUNA：`content-length: 2918598656`），宿主在窗口内不回调 `success`
- **THEN** 客户端在截止时间结算，读数只含窗口内实际读到的字节，并 abort 四条并发连接，不等整份文件读完。

#### Scenario: 先达到字节预算

- **WHEN** 下载源比预算快，窗口还没到就已经读满方向字节上限
- **THEN** 立即按上限结算并中止在途连接，`limited` 标为该方向因达上限提前结束。

#### Scenario: 无 User-Agent 的请求被镜像拒绝

- **WHEN** 请求不带 `User-Agent`
- **THEN** 该连接按失败处理，不得据此产出下载读数（实测 TUNA 返回 403）。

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
