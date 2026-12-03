# Proposal

## Why

用户实测：上传阶段只跑了六七秒就结束，远不到约定的 10 秒，也没触及 1 GB 流量上限。下载同样受同一机制影响，只是在快网络上前序阶段更短、看不出来。

根因是整轮上限写死 30 秒（`candidate-round-contract.ts` 的 `ROUND_LIMIT_MS`），而每个方向的截止取 `min(整轮剩余, 本阶段名义窗口)`。整轮预算因此是一条所有人共用的时间轴：前序阶段（读连接 1 秒、候选请求 2 秒、选点 1.2 秒、三次正式延迟各 2.5 秒，峰值合计 11.7 秒）每多花一秒，都是从后面的上传窗口里扣的。30 秒减去前序峰值与下载 10 秒后只剩约 8.3 秒；再加上真机主线程卡顿把收尾定时器拖后，就落到用户看到的五六秒，最坏时整轮在 30 秒处被判超时，已经拿到的上传读数直接丢掉。

用户裁定（2026-12-03）：优先保证测速流程跑完、成绩准确，预算该放就放；总预算必须可推导，不许拍脑袋；不能缩短任一个方向的名义 10 秒。

## What Changes

- 删除写死的 `ROUND_LIMIT_MS = 30_000`，改为从各阶段上限推导：
  `roundBudgetMs(budget) = 前序阶段上限之和(11 700) + budget.downloadMaxMs + budget.uploadMaxMs + 调度余量(6 000)`，Hub 默认预算下 37 700 ms。前序阶段上限之和由 `CONNECTION_LIMIT_MS`、`CANDIDATE_REQUEST_LIMIT_MS`、`SELECTION_WINDOW_MS`、`LATENCY_SAMPLE_COUNT × PING_LIMIT_MS` 相加得出，改任一阶段上限时这一处同步。
- 整轮截止分两段：候选到达前只覆盖前序阶段（`PRE_MEASUREMENT_LIMIT_MS`），因为此时还没有任何方向能开始测量；候选到达后按本批 `budget` 重算并重新挂表（`armRoundDeadline`）。这样整轮上限跟随 Hub 预算，而不是反过来压缩方向窗口。
- 候选源不再用整轮常量截断批次截止：`batch.deadlineMs` 只表达快照自身有效期 `requestedAtMs + (expiresAtMs - asOfMs)`，由 `v1-round` 与整轮截止取较早者。此前它在 30 秒处截断，会连带把上传窗口截掉。
- 前序阶段超出整轮预算时明确判超时：`measure()` 在发出任何吞吐请求之前检查剩余整轮时间是否装得下两个方向的名义窗口，装不下就按超时结束，不产出被截短窗口的「有效」读数。
- 上传段长自适应：固定 8 MiB 一段时，10 秒窗口要求上行持续 ≥ 6.7 Mbps，手机上行低于该值时一段都完不成、该方向判无读数。生产态改为首段 512 KiB、之后按实测速率把每段钳到约 1.5 秒（上限 8 MiB、下限 256 KiB）；注入 `uploadSegmentBytes` 时仍按注入值固定，测试口径不变。
- 同步 `docs/product/precision-speed.md`、`src/platform/speed-test/README.md`、`src/features/speed-test/CANDIDATE-CORE.md` 与 `add-network-speed-test` 的规格、设计、传输裁决。

不改 Hub 仓，不改测速节点协议，不缩短任一方向的名义 10 秒。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- network-speed-test：整轮上限的推导方式、方向窗口与整轮截止的关系、上传分段长度策略。

## Impact

`src/features/speed-test/candidate-round-contract.ts`、`home/v1-round.ts`、`src/platform/speed-test/candidate-source-v1.ts`、`src/platform/wechat/measurement-adapter.ts` 及对应测试；`tests/speed-test-home/round-budget.test.ts`（新增）与 `tests/speed-test-measurement/adapter.test.ts`。旧本地清单会话（`features/speed-test/session.ts`）不在本轮接入路径上，保持原样并标注，见 `tasks.md` 第 4 节。
