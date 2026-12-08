# 验证记录：候选批次接收上限与选点探测预算

基线 `dev@f23b712`。本变更只读 Hub 仓（`rust/miniapp-hub@b04113d`），未对它做任何写入。

## 1. 接收上限

- 具名常量：`src/features/speed-test/candidate-round-contract.ts` 的 `MAX_BATCH_CANDIDATES = 6`，仅由 `src/platform/speed-test/candidate-dto-v1.ts:160` 的批次校验引用。
- 全仓再查无其它硬编码候选条数：`> 3` 只此一处，已改；`candidates.ts` 的 `MAX_CANDIDATES = 4` 是本地清单排名输出上限，与接收上界无关，保持不变。
- 契约用例（不依赖对账夹具，无夹具环境也会执行）：1/2/3/4/6 条通过并保持顺序，7 条整批拒绝。见 `tests/speed-test/candidate-batch-cap.test.ts`。
- 体积：6 条带吞吐端点的候选体 3304 字节（3 条为 1705 字节），远小于 `CANDIDATE_BODY_MAX_BYTES = 32 KiB`。

## 2. 探测预算

协调者给出的粗算是「6 条 × 1.2 秒，2 条一批 = 3 批 = 3.6 秒 > 3 秒窗口」。这个账按串行批次成立，但 Hub 路径不是串行批次：

- 线上首页走 `src/features/speed-test/home/v1-round.ts` 的 `measure()`，探测是一次 `Promise.all` 并发（`v1-round.ts:295`），每条的超时是 `selectionDeadlineMs()`（`candidate-round-contract.ts:76`）：`min(batch.deadlineMs, 选点开始 + min(普通 1200 / 弱网 2000, budget.selectionMaxMs))`。并发探测共享一个窗口，首屏等待等于窗口，不随条数线性增长。
- 被引用的 `NODE_PROBE_WINDOW_MS = 3000` / `NODE_PROBE_BATCH_SIZE = 2` 分批循环只在 `session.ts:330` 的 `selectNode` 里，而 `selectNode` 仅在 `deps.fetchCandidates` 不存在时使用（`session.ts:450`）。它的输入是 `rankCandidates()` 输出，上限 `MAX_CANDIDATES = 4`，两批各 1.2 秒共 2.4 秒，落在 3 秒窗口内，因此 Hub 批次不会进入那个循环，窗口无需放宽。
- 结论：保留 `slice`，普通 5 条、弱网 2 条（`probeCandidateLimit`），仍单批并发、不发第二批，窗口不变（1200 / 2000 ms）。并发数按宿主 WSS 并发建连能力封顶而不是按接收上界：满批 6 条时第 6 条不发探测，不为多探一条排到并发上限之外。弱网保持 2 条，因为 2G/3G 一次握手就占掉 2 秒窗口的大半，并列更多只会互相拖慢。
- 用例：`tests/speed-test-home/probe-budget.test.ts` 直接驱动 `createV1RoundSession`，用假时钟验证 6 条候选下 wifi/4g 只发 5 条探测、3g/unknown 只发 2 条，全部共享同一窗口；窗口到期时未结算的探测被裁切，正式延迟阶段恰在窗口结束时开始（延迟截止 = 窗口 + 2500 ms），平手取 Hub 顺序第一条。旧代码在同样输入下只发 3 条，该用例会失败。
- 夹具用例 N04 同步改为 6 条候选与新的探测并发数（`tests/speed-test-home/v1-home.test.ts`）。

## 3. 首屏等待

- 选点时间下限不变：并发探测，窗口到期即结束，普通档最多 1200 ms、弱网档最多 2000 ms。用例里断言正式延迟阶段恰在窗口结束时开始，说明 6 条候选没有产生 3 批串行累加。
- 同步开销：`parseCandidateDtoV1` 单次解析 3 条 0.034 ms、6 条 0.063 ms（各 1000 次均值），增量约 0.03 ms，相对 1200 ms 窗口可忽略。
- 未做真机首屏计时；上面的数字是可复现的计算与单测，不是设备实测。

## 4. 测试三元组

| 状态           | tests | pass | fail | skipped | 耗时        |
| -------------- | ----- | ---- | ---- | ------- | ----------- |
| 基线 `f23b712` | 538   | 495  | 0    | 43      | 15.6–16.5 s |
| 本变更         | 546   | 503  | 0    | 43      | 15.5–18.2 s |

增量全部是本次新增用例（契约 4 条 + 选点预算 4 条）。协调者给出的基线 497 / 492 / 5 与本机不一致：本机缺 `PS_CANDIDATE_FIXTURE` / `PS_SCORE_FIXTURE` / `PS_RANKING_CHROME` 时，这些文件按 skip 注册（各文件顶部保留全部用例、只标跳过），而不是在加载阶段整文件失败折成 1 条文件级条目。因此同一 `HEAD` 在两套环境下总数不同，失败数也不同，不是回归。

`pnpm typecheck`、`npx eslint src/features/speed-test src/platform/speed-test tests/speed-test tests/speed-test-home`、`pnpm spec`（13/13 严格）均通过。

## 5. 未验证与残留

- **宿主 WSS 并发上限未探测。** 并发探测数 5 依据微信文档口径（同时最多 5 条 WebSocket 连接）与「同链路并发握手越多、设备报出的往返越受排队影响」，未在目标基础库和 renderer 的真实 IDE 中探测。复核后若上限更小，改 `MAX_PROBED_CANDIDATES` 一处即可。
- **首屏与选点质量未做真机对比。** 无设备时无法给出接收 6 条前后选中节点的真实差异。
- **夹具用例 N04 未在本机执行。** 缺 `PS_CANDIDATE_FIXTURE` 时它按 skip 处理；同语义的断言已由无夹具的 `probe-budget.test.ts` 覆盖。
- **Hub 侧尚未到位。** `rust/miniapp-hub@b04113d` 仍是 `MAX_CANDIDATES = 3`（`catalog/publication_gate.rs:8`），OpenAPI 写 1–3。T109 需同时改 `.take(MAX_CANDIDATES)`、OpenAPI `max_items`，并核对 6 条响应体仍在 `MAX_RESPONSE_BYTES = 32 KiB` 内。落地前客户端 1–6 是 1–3 的超集，不会因上界不一致而拒收。
- **Hub 路径没有客户端归属排名。** 用户裁定「客户端自己按省份邻近 + 运营商 + 实测延迟排名」目前只在本地清单路径成立：`rankCandidates` / `provincePriority` 只被 `session.ts` 的 `selectNode` 使用；Hub 路径（`v1-round.ts:295`）只按实测往返取最快，探测名单取 Hub 顺序的前 N 条，而 Hub 不排序（`publication_snapshot.rs` 的 `ranked_nodes` 来自 `facts.members`，只过滤不排序）。因此满批 6 条时第 6 条既不被探测，也未按归属参与取舍。补齐需要独立变更（需先定义 Hub 自由文本省市/运营商到本地省份码与运营商枚举的映射），不在本次范围内。
