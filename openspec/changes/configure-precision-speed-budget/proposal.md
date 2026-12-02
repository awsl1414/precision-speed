# Proposal

## Why

用户裁定（2026-12-03）：上行、下行各测 10 秒，或者下行流量超过 1 GiB、上行流量超过 100 MiB 就结束测速；「现在测速速度多数在 30 m/s 以上，12 m 一定测不出实际速度，禁止兼容设计」。旧规格的方向最多 6 秒、Wi-Fi 合计 12.09375 MiB 在 30 MB/s 以上链路必然先到量，测出的只是载荷上限折算值（T77 P4 因此显示 0.25 Mbps）。Hub 侧把预算改为 `settings.products.precision_speed.budget` 可配置（Hub T79），客户端只认下发值。

## What Changes

- 预算全部取自 Hub 下发的 `budget`；删除客户端第二份流量上限（`NETWORK_MAX_BYTES` 与 `profile` 参数），不保留按网络类型切换的分支。
- 每个方向在「时间窗用完」与「达到该方向字节上限」两者中先到者结束，两种都是正常结束并产出读数；只有该方向零字节（上传一段都未完成）才是无响应。
- `limited` 只表示因达到字节上限而提前结束，与时间窗长短无关。
- 上传改为固定长度分段 `POST`（默认 8 MiB，可注入段长），段内复用同一缓冲区，到点用已完成段回执之和结算，避免一次性 100 MiB 载荷。
- 候选 DTO 只校验宿主可观测范围（时间 1–60000 ms、字节 1–8 GiB），超出即整条拒绝，不静默截断。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- network-speed-test：方向预算的来源与结束条件、`limited` 语义、上传分段与到点结算。

## Impact

`src/platform/speed-test/candidate-dto-v1.ts`、`src/features/speed-test/candidate-measurement.ts`、`src/platform/wechat/measurement-adapter.ts`、`src/features/speed-test/home/v1-round.ts` 及对应测试与产品文档。不改 Hub 仓（Hub 侧由 T79 负责），不改测速节点协议，不引入旧值兼容分支。
