# Tasks

## 1. 取证（真实环境，先于修复）

- [x] 1.1 用 `tests/support/real-round.ts` 在 Node 里跑首页同一条 v1 路径：真实 Hub 候选（本机 5150）、真实 speedtest.cn 节点的 HTTPS 吞吐与 WSS 回显，只把 `wx.request` / `wx.connectSocket` 换成 node:http(s) 与内置 WebSocket，打印每个阶段的开始/结束时间戳、实际截止、字节数与结束原因。
- [x] 1.2 快档实测（本机直连）：读连接 0 ms、候选请求 50 ms、选点 350 ms、三次延迟 1 570 ms、下载 10 001 ms、上传 10 000 ms，整轮 22.6 秒。前序只有约 2 秒时 30 秒够用，缺陷不显形。
- [x] 1.3 慢档实测（模拟真机前序上限）：读连接 950 ms、候选请求 1 960 ms、选点 1 150 ms、三次延迟各 2 450 ms（合计 11 433 ms）、下载 10 001 ms，上传只拿到 8 564 ms 窗口，整轮在 30 000 ms 处被判 `timeout`，已拿到的上传读数被丢弃。
- [x] 1.4 确认批次截止不是约束：实测 `expiresAtMs - asOfMs` 为 197 940–1 649 435 ms（远大于整轮预算），整轮预算是唯一约束。

## 2. 修复

- [x] 2.1 `candidate-round-contract.ts` 删除 `ROUND_LIMIT_MS = 30_000`，新增 `CANDIDATE_REQUEST_LIMIT_MS`、`SELECTION_WINDOW_MS`、`SELECTION_WINDOW_WEAK_MS`、`LATENCY_SAMPLE_COUNT`、`ROUND_MARGIN_MS`、`PRE_MEASUREMENT_BUDGET_MS`、`PRE_MEASUREMENT_LIMIT_MS` 与 `roundBudgetMs(budget)`。
- [x] 2.2 `home/v1-round.ts` 整轮截止分两段：起测按 `PRE_MEASUREMENT_LIMIT_MS` 挂表，候选到达后按本批预算重算并换表（`armRoundDeadline`），阶段与批次截止取较早者；延迟采样次数改引用 `LATENCY_SAMPLE_COUNT`。
- [x] 2.3 `home/v1-round.ts` 的 `measure()` 在前序阶段用掉本该留给双向窗口的预算时明确判超时，不发任何吞吐请求。
- [x] 2.4 `platform/speed-test/candidate-source-v1.ts` 批次截止改为快照有效期，不再乘整轮常量；请求截止改用 `PRE_MEASUREMENT_LIMIT_MS` 与 `CANDIDATE_REQUEST_LIMIT_MS`。
- [x] 2.5 `platform/wechat/measurement-adapter.ts` 上传段长自适应：首段 512 KiB，之后按实测速率钳到约 1.5 秒（上限 8 MiB、下限 256 KiB）；注入段长时保持固定。

## 3. 验证

- [x] 3.1 回归断言：`PRE_MEASUREMENT_BUDGET_MS` 等于各阶段上限之和，`roundBudgetMs(默认预算) = 37 700 ms` 且不小于「前序 + 双向窗口」。 [用例](../../../tests/speed-test-home/round-budget.test.ts)
- [x] 3.2 行为断言：前序阶段用满自身预算后，上传仍拿到完整 10 000 ms 窗口且整轮成功；前序超出整轮预算时在打开任何吞吐阶段之前判超时。旧实现在这两条上失败（上传窗口 8 650 ms、无超时收口）。
- [x] 3.3 慢上行分段断言：1 Mbps 下窗口内至少完成一次回执并产出读数；旧实现（固定 8 MiB）该用例失败。 [用例](../../../tests/speed-test-measurement/adapter.test.ts)
- [x] 3.4 修复后同一慢档复测：上传窗口 10 000 ms、7 个分段 58 720 256 字节、耗时 9 207 ms，整轮 31 433 ms 成功结束（旧实现同时在 30 000 ms 处超时）。
- [x] 3.5 `npm run typecheck`、`npm test`（547→551，504→508 通过，0 失败，43 跳过）、`npm run lint`（0 errors / 10 warnings，与基线一致）、`npm run spec` 全绿。

## 4. 两条测速路径

- [x] 4.1 确认首页走 `platform/wechat/speed-test-runtime.ts` → `composeV1SpeedTest` → `createV1RoundSession`（`home/v1-round.ts`）；`features/speed-test/session.ts` 的 `ROUND_LIMIT_MS` 与 `DIRECTION_LIMIT_MS = 6 000` 只服务本地清单会话，首页不可达，用户的 6 秒不是它造成的。
- [x] 4.2 本轮不删除该路径：它仍承载本地清单选点与 `getSpeedTestTrafficLimits`，删除会连带移除两个测试文件与公开导出，超出缺陷修复范围。改为在文件内标注它是本地清单路径、首页不接入，并保留原有截止语义。

## 5. 文档

- [x] 5.1 `docs/product/precision-speed.md`：取消条件不再写「30 秒上限」，补充整轮上限的推导与「前序阶段不扣方向窗口」。
- [x] 5.2 `src/platform/speed-test/README.md` 与 `src/features/speed-test/CANDIDATE-CORE.md`：同步整轮预算推导与上传段长自适应。
- [x] 5.3 `add-network-speed-test` 的规格（全轮 ≤30 秒）、设计（快照截止与整轮截止的关系）、传输裁决（建立 30 秒截止）逐条改为推导式表述。
