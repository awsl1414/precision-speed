# Proposal

## Why

用户报：下行阶段仪表盘读数断续，3 秒内出现「速度 → `-` → 速度」。

成因在读数有效性的判据本身，不在保持期的长短。宿主对带 `Content-Length`、无 `Transfer-Encoding: chunked` 的响应不回调 `onChunkReceived`（`measurement-adapter.ts` 的实测结论），下行的字节只在每段请求的 `success` 里到达一次。段长按「本段实测速率 × 剩余窗口 × 1/3」自适应（节点路径恒为这一种宿主，直链在首段未收到分块时也走这条），10 秒窗口里首段之后的段常要跑 2 秒以上。于是「段间隙 + 段内零回调」叠加，出现超过 `holdMs = 2 × 节拍 = 2 秒` 的样本空档。

旧判据只看「距上次发布多久」，因此这段真实传输被当成读数失效：无样本的拍点把读数清成占位；即使样本恰好在拍点前到达，`settleReading` 也按 `pendingAt - readingPublishedAt > holdMs` 把它判成失效、只用来重新立锚点。两种分支都是用户看到的 `-`。段内没有中间样本不是链路的属性，是宿主的交付方式，所以「多久没发布」根本不构成读数失效的证据。

## What Changes

- 传输状态成为读数有效性的依据：适配器在「本方向有请求在途」与「已无在途请求」之间翻转时上报一次状态（`PhaseLimits.onTransfer`），候选层按方向补齐后交给轮次层（`MeasurementInput.onTransfer`），轮次层用 `Run.transferring` 决定空档判据要不要生效。
- 判据改为：本方向仍有在途请求时不判空档（读数留在仪表盘上）；确认已无在途请求、且距上次发布超过 `2 × 节拍` 才回待测占位。保持期仍固定为 `2 × 节拍`，节拍仍固定 1 秒可配置，两者都不动。
- 段间不产生「无传输」的假边沿：段与段之间是同步续发的（上一段的 `success` 里直接发下一段），适配器只在状态翻转时上报，所以一条持续传输的方向从首段到结算只上报一次 `true` 与一次 `false`。
- `settleReading` 的拍内样本分支不再用 `lapsed` 丢弃新到达的样本：样本是刚到达的真实字节，窗口是从锚点到它的真实耗时，它总能发布。该分支在传输状态到位后已不可达，保留就是留一条闪动路径。
- 不引入「保持多久」的新常量，也不调大 `holdMs`。传输中读数的保留上限由本方向的窗口兜底：到点结算后阶段推进，读数不会停在一个已结束的方向上。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- network-speed-test：实时读数的有效性判据（传输状态优先于「距上次发布」），以及空档期保留读数的场景。

## Impact

`src/features/speed-test/contracts.ts`（新增 `SpeedTestTransferReporter`）、`candidate-measurement.ts`（`PhaseLimits.onTransfer` 与按方向补齐）、`home/v1-round.ts`（`readingLapsed` 判据、`reportTransfer`、拍内样本分支）、`src/platform/wechat/measurement-adapter.ts`（下行直链/节点与上行三条路径上报传输状态）。

测试：`tests/speed-test-home/live-reading.test.ts`（段间隙有在途传输不回占位、确认无传输的空档仍回占位）、`tests/speed-test-measurement/live-progress.test.ts`（适配器的状态序列、真实适配器全链路段间隙不刷占位）。

文档：`src/features/speed-test/CANDIDATE-CORE.md`、`src/platform/speed-test/README.md`、`docs/product/precision-speed.md`。

## 未验证

- 真机（微信 IDE + 目标基础库）上的读数连续性：本变更的验证是合成时钟下的适配器与轮次全链路用例，没有在真机上重跑 3 秒窗口的仪表盘录制。
- 在途请求一直不回调（链路挂死）时，读数会停在最后速率直到本方向窗口到点，而不是提前回占位。这是「无法区分宿主缓冲交付与链路停摆」的已知代价，本变更不引入额外探测。
