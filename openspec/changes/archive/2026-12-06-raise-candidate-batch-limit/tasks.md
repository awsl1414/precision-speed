# Tasks

## 1. 契约接收上限

- [x] 1.1 `candidate-round-contract.ts` 新增 `MAX_BATCH_CANDIDATES = 6`，说明它只做接收上界、不排序也不截断，并与本地清单排名上限 `MAX_CANDIDATES` 区分。
- [x] 1.2 `candidate-dto-v1.ts` 的批次校验改引用该常量，删除字面量 `3`；`> 6` 整批拒绝。全仓再查无其它硬编码候选条数。
- [x] 1.3 补契约用例：1/2/3/4/6 条通过并保持顺序，7 条拒绝；6 条带吞吐端点的候选体 3304 字节（约 3.2 KiB），仍小于 `CANDIDATE_BODY_MAX_BYTES` 32 KiB。 [用例](../../../tests/speed-test/candidate-batch-cap.test.ts)

## 2. 选点探测预算

- [x] 2.1 `candidate-round-contract.ts` 新增 `MAX_PROBED_CANDIDATES = 5`、`MAX_PROBED_CANDIDATES_WEAK = 2` 与 `probeCandidateLimit(weak)`。
- [x] 2.2 `home/v1-round.ts`（线上首页）与 `session.ts`（本地清单会话的 Hub 分支）把 `.slice(0, weak ? 2 : 3)` 改为 `.slice(0, probeCandidateLimit(weak))`。
- [x] 2.3 确认并发探测是单批 `Promise.all`，不做串行轮次：首屏等待由窗口决定，不随条数增长，因此无需放宽窗口。
- [x] 2.4 确认本地清单路径（`session.ts` 的 `selectNode`、`NODE_PROBE_WINDOW_MS`、`NODE_PROBE_BATCH_SIZE`）不受本次影响：它的输入是 `rankCandidates` 输出，上限仍是 `MAX_CANDIDATES = 4`，两批各 2 条共 2.4 秒，落在 3 秒窗口内。
- [x] 2.5 补选点用例：6 条候选下 wifi/4g 只并发探 5 条、3g/unknown 探 2 条，5 条共享 1200 ms、2 条共享 2000 ms；未结算的探测随窗口裁切，平手取 Hub 顺序第一条。 [用例](../../../tests/speed-test-home/probe-budget.test.ts)
- [x] 2.6 更新夹具用例 N04 到 6 条候选与新的探测并发数。

## 3. 文档与规格

- [x] 3.1 `src/platform/speed-test/README.md` 的组合契约改为「接收 1–6 条；普通并发探前五站共 1.2 秒，弱网前两站共 2 秒」，并写明并发数为何按宿主建连而不是按接收上界。
- [x] 3.2 `add-network-speed-test` 的规格、设计与传输裁决同步：候选 1–3 项改为 1–6 项，普通最多 3 站改为 5 站。
- [x] 3.3 `pnpm spec` 严格校验通过。
