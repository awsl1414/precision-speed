# 新版候选与完成事实内核

首页通过 [V1 单轮装配](../../platform/speed-test/README.md) 使用本内核。固定微信装配不注入未经验证的传输；旧 HTTP Hub 路径不是兼容入口，也不作为回退。

## 宿主接线边界

- `platform/speed-test/candidate-source-v1.ts` 接收注入的匿名 GET、应用键、适配键查询及单调时钟。宿主须使用配置并获准的 Hub HTTPS origin，不发送凭据、不跟随跳转，在解码前限制响应体，返回原始响应字节。应长持有同一应用的 source 以保留 429 等待；每次用户主动发起用新的轮次 ID、同一时钟与该轮起点，不复用候选。没有请求口或允许运行的条件时不构造或调用它。
- `platform/speed-test/candidate-dto-v1.ts` 检查整批后才允许按支持键筛选。下载源与 `candidates` 同级：`download` 必须是 `{url, source}`，`url` 是 https 绝对地址、无 query、无 fragment、指向一个文件，`source` 取值 `direct` 或 `node`；缺失或不合形即整批拒收。候选上不再有 `downloadUrl`，残留该字段不参与解析，也不留「候选有就用候选」的双路径。WSS 按规范主机与实际端口去重；实际调用使用原始 URL。`matchesCandidateDomains` 只比对已归一化的两栏证据（HTTPS 保留显式端口形态）；它不证明 AppID 配置、运营许可或 TLS 生效。无获准参数时拒绝查询串，不从例址推导路径或参数。
- `features/speed-test/candidate-measurement.ts` 接收本轮选中的 ID。`authorize` 必须是无网络的检查，按完整端点、真实用途、具体端口和许可决定是否提供可核对的端点指纹；缺证据即拒绝。指纹只覆盖 socket 与 upload（上传端点必须与 socket 同主机同端口、路径 `/upload`）；下载源属于批次，随 `RoundIdentity.download` 下达，既不参与同源检查，也不能由 `socketUrl` 推导，更不改动指纹。`open` 只创建一个可控连接，不重试、不换站；`download`、`upload` 应按给定截止与载荷上限停止调度（包括控制、握手、尾量在内的协议约束仍须经许可确定）。注入操作的 `cancel` 和连接的 `close` 必须能立即停止新的调度并释放监听；已在途的物理传输可能不能追回。注入时钟和定时器须共用一个单调时间轴，定时回调不得同步触发。阶段上下文另带可选的实时上报口（累计字节 + 该方向已用耗时），只供运行态仪表盘展示；窗口起点是该方向开始传输的时刻，与方向结算同源，分块回调与段完成回调都会上报（宿主不回调分块时后者是唯一来源）；适配器不得把上报值写进方向事实，也不得因此延长或提前结束窗口。
- 每个方向的预算只来自 Hub 下发的 `budget`（默认每方向 10 秒、下载 1 GiB、上传 100 MiB），客户端不再保存第二份流量上限。每个方向正式窗口前先跑一段稳定期（默认 1.5 秒、只计流量不产读数），让移动网络建连后的带宽爬坡先结束。稳定期是**时间窗**：构建期用 `VITE_PRECISION_SPEED_WARMUP_MS` 配置（只认正整数，缺失/非法/非正回落 1500 ms，越界夹到 `[400, 5000]`，见 `.env.example`），字节额度只是按「预热时长 × 2.5 MB/ms」放大的兜底安全帽，正常链路上永远由时间结束预热——旧的 512 KiB 硬上限在 300 Mbps 上只有 14 ms，等于把预热取消；安全帽只在 20 Gbps 以上的异常链路或宿主忽略截止时间时才先到。方向字节预算撑不起一段预热（低于 1 MiB）、或本轮剩余时间不足 400 ms 时直接跳过预热，预热字节只从该方向预算里扣。稳定期占用独立整轮时间，不从方向窗口里扣。整轮上限不写死：`candidate-round-contract.ts` 的 `roundBudgetMs()` 按「前序阶段上限之和 + 两个方向已生效的预热配置值 + 双向窗口 + 6 秒余量」推导，`home/v1-round.ts` 在候选到达后重算并重新挂表，前序阶段因此不会挤掉任一方向的窗口。方向在「时间窗用完」与「达到该方向字节上限」两者中先到者结束，两种都是正常结束并产出读数；只有该方向一个有效字节都没拿到（上传一段都没完成）才算 `timeout`/失败。下载的边界只有这两个判据。下行按 `download.source` 分派且只开一条连接：直链（`direct`）按 `Range` 分段读取（段长自适应：首段小值探测，宿主流式回调分块时取上限、否则按剩余窗口留余量），每段只接受 `206`，段间首尾相接累计字节，非 `206`（除表示源已读完的 `416`）不算样本；节点（`node`）按 `?size=` 分段串行下发：首段取节点最小正文 10 MiB，每段 `success` 后按本段实测速率与剩余窗口重估下一段（钳在 `[10 MiB, 64 MiB]`），每段只接受 `200`，段间累计字节。节点下行不能一次按剩余预算下发：节点按 `size` 精确生成正文，10 GB 预算的正文在窗口内跑不完，而实测微信宿主对非 chunked 响应不回调 `onChunkReceived`，字节只能随 `success` 到达，因此到点只能结算已完整返回的段，段长必须给完成留余量（沿用直链的 1/3 剩余窗口）。节点认 `size` 不认 `Range`（`Range` 被忽略），无法部分读取；下行低于约 8.4 Mbps（10 MiB / 10 秒）时首段跑不完，该方向无读数。直链文件建议大于 1 GB（更好的是不小于「目标带宽 × 10 秒」，千兆约 1.25 GB、万兆约 12.5 GB）：不是硬约束，但文件在窗口内被读尽会让读数失去意义——客户端仍按已读字节与实测耗时结算，万兆网配 5 MB 文件会得到远超线路能力的值；文件小于 1 MiB 探测段则无读数。`node` 来源不受此限，字节由节点现生成。到点或用完预算就用已读字节结算并 abort 在途请求，不得等正文读完，也不得用 `content-length` 划界。下载的「已读字节」按来源口径不同：直链是已完成段加在途分块，节点是已完整返回的段（宿主不回调分块时在途段没有可计数字节）。
- 适配器只在确认应用层有效结束后归一化方向事实（内部边界，不是帧格式）。两方向都带 `snapshotVersion`、`endpointFingerprint`、`measurementRound`、`direction`、`validEnd` 和 `elapsedMs`；下载还带 `effectiveBytes`，上传还带 `serverReceivedBytes` 和 `ackRound`。握手及 `send` 完成不产生事实，活性标记不得计入有效载荷。到点结算时用窗口内已收字节与末块（或末个已完成段）时间，不用定时器实际触发时间，避免把样本挤到窗口外；窗口起点是该方向开始传输的时刻，所以段与段之间的等待计入分母，不会出现「分子含全部段字节、分母只含末段耗时」。`limited` 只表示因达到字节上限而提前结束，与时间窗长短无关；单向有效至多得到 `partial`，不填零。`complete` 只证明同站同轮双向完成，不等于成绩资格；必需时延、口径、落地与上报不在此切片内。
- 上传按固定长度段串行发送：每段各自带 `Content-Length`、各自校验 `upload size:<N>` 回执，段内复用同一缓冲区，峰值内存是段长而不是整个预算。生产态段长自适应（首段 512 KiB，之后按实测速率把每段钳到约 1.5 秒，上限 8 MiB、下限 256 KiB）：固定 8 MiB 时 10 秒窗口要求上行持续 ≥ 6.7 Mbps，手机上行低于该值时一段都完不成，该方向只能判无读数。注入 `uploadSegmentBytes` 时按注入值固定，测试口径不变。T80 实测该节点按请求计字节，12 段 8 MiB 加 1 段 4 MiB 的回执之和等于单段 100 MiB 的 `upload size:104857600`。
- `selectionDeadlineMs` 提供共享起点下单站的截止计算。`home/v1-round.ts` 负责并行选站、正式时延、阶段交接与封存；页面及已有 App 生命周期桥只转交可见性与取消事件。
- 现役 V1 内核在 `home/v1-round.ts` 的 `readNow` 检测时钟回拨与非有限值，命中即当轮以 `timing` 终止，不会把已经发生的读数当成有效样本，也不会重新挂表。仪表盘实时读数按固定节拍刷新：构建期用 `VITE_PRECISION_SPEED_READING_INTERVAL_MS` 配置拍长（只认正整数，缺失/非法/非正回落 1000 ms，越界夹到 `[250, 5000]`，见 `.env.example`），一拍最多更新一次。首条样本立即发布（它用适配器自带的耗时做窗口，起点是本方向开始传输的时刻，因此不会把稳定期预热摊进来），同时启动节拍；之后到达的样本只更新拍内待结算点，节拍到点按「本拍样本 − 上次发布点」的累计字节增量和墙钟增量发布。拍内只留最后一条样本，所以降频不丢字节，也没有引入平滑或滤波，每个读数仍然是锚点之间的真实增量。延迟阶段同口径：三条采样落在一拍内只刷新一次。上一段读数不会被新样本立即踢掉，也不会在空档里回占位：保持期固定为 2 倍节拍（默认 2 秒），超过才回落待测占位，进入新方向先回占位。发布频率因此不再等于适配器回调频率（直链分块每秒可达数十次），而是每秒一次，这正是上轮「新样本晚于锚点即发布」导致的闪动的修正——保持节拍而不是取消节拍。实时值不参与结算。注入时钟一旦回拨，读数窗口与截止判据都会失真，平台层换单调源（`src/platform/wechat/speed-test-runtime.ts` 的 `now: Date.now`）须按 `AGENTS.md` 在真实微信 IDE + 目标基础库探测后再用，探测前不要改动现役源。

## 定向验证

使用已对账的只读 `fixture-v1.json`（`ps-speed-score-v1-reconcile.2`）；测试先校验 SHA-256，再将夹具内嵌套方向事实投影成内部适配器结果。未发现本切片所用字段与冻结合同矛盾。不复制夹具，不导入 Hub 代码；所有请求与连接均为本仓内存替身。

```sh
PS_CANDIDATE_FIXTURE=/path/to/fixture-v1.json node --test tests/speed-test/candidate-core.test.ts
tsc --ignoreConfig --noEmit --strict --allowImportingTsExtensions --module nodenext --target es2020 --lib es2020 src/features/speed-test/{candidate-measurement,candidate-round-contract,round-timed-operation}.ts src/platform/speed-test/{candidate-dto-v1,candidate-source-v1}.ts
```

下载源的截止中止要在真实直链上取证（默认跳过，因为 `node --test tests/` 在断网环境执行）：

```sh
PS_DIRECT_LIVE=1 node --test tests/speed-test-measurement/direct-download-live.test.ts
```

未验：获准的真实协议和端点规则、目标 AppID 两栏生效、真实 SocketTask 与断网/切网/后台释放、关闭调试的 iOS/Android Wi-Fi/蜂窝用户手测、整仓构建与联调。本切片不签收完整 3.1 或生产能力。
