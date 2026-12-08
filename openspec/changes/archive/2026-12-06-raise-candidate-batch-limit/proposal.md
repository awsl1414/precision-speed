# Proposal

## Why

用户裁定：Hub 返回所有合格节点（最多 6 条），客户端自己按省份邻近、运营商和实测延迟排名后选最优；排序留在客户端，Hub 不做排序。Hub 侧 T109 把候选下发上限从 3 提到 6。

前端此前在候选 DTO 校验里写死「超过 3 条即整批拒绝」，Hub 一旦返回 4–6 条，客户端就判协议错误，首页无节点可用。这是契约上界不一致，不是节点故障，因此直接改成新上界，不做 3 条与 6 条的双路径。

## What Changes

- 候选批次接收上界改为具名常量 `MAX_BATCH_CANDIDATES = 6`（`src/features/speed-test/candidate-round-contract.ts`），DTO 校验只引用这一处；超过上限整批拒绝，不截断到前 N 条。
- 接收上界与选点并发探测数分开。并发探测数由宿主 WSS 并发建连能力封顶：普通档 5 条、弱网档 2 条（`probeCandidateLimit`）。仍是单批并发、不发第二批，共享窗口保持普通 1200 ms、弱网 2000 ms；因此满批 6 条时第 6 条不参与探测。
- 选点探测不按「每条 1.2 秒」串行累加：Hub 路径是一次 `Promise.all` 并发探测，共享一个窗口，首屏等待由窗口决定，不随接收条数增长。`session.ts` 里的 `NODE_PROBE_WINDOW_MS = 3000` 与 `NODE_PROBE_BATCH_SIZE = 2` 只服务本地清单路径，其输入是 `rankCandidates` 输出（上限 `MAX_CANDIDATES = 4`），Hub 批次不会进入那个分批循环。
- 不新增排序逻辑，不改 `rankCandidates` / `provincePriority`。本地清单排名输出上限 `MAX_CANDIDATES = 4` 保持不变：它约束的是本地清单按 2 条一批、3 秒窗口探测的批次（两批各 1.2 秒共 2.4 秒，落在窗口内），不是 Hub 批次。
- 更新描述「最多三站」的规格、设计与 README。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- network-speed-test：候选批次的接收上界，以及选点并发探测数与共享窗口。

## Impact

`src/features/speed-test/candidate-round-contract.ts`、`src/platform/speed-test/candidate-dto-v1.ts`、`src/features/speed-test/home/v1-round.ts`、`src/features/speed-test/session.ts`（本地清单会话的同名 Hub 分支）、`tests/speed-test/candidate-batch-cap.test.ts`、`tests/speed-test-home/probe-budget.test.ts`、`tests/speed-test-home/v1-home.test.ts`、`src/platform/speed-test/README.md`、`openspec/changes/add-network-speed-test/`。

只读 Hub 仓，不改它；Hub 侧上限由 T109 负责。两边约定同一个数字 6，T109 若改用别的值，以 T109 回执为准再调整。不引入兼容分支、不保留旧上界、不加平台分支。

## 未验证

- 宿主对同时存在的 WSS 连接数上限（微信文档口径为 5）尚未在目标基础库和 renderer 的真实 IDE 中探测。探测并发数 5 是按该口径与「同链路并发握手越多、实测往返越失真」估算的上界，需真机复核后视结果调整。
- 首屏等待与选点质量的真实对比需真机与真实节点；本变更只用可复现用例钉住并发数与共享窗口，并用解析耗时对比说明接收 6 条带来的同步开销可忽略。
