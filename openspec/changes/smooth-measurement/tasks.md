# Tasks

## 1. 预热改为时长驱动

- [ ] 1.1 `src/features/speed-test/candidate-round-contract.ts`：`STABILIZE_MAX_BYTES` 从「硬上限」降级为「安全帽」，按预热时长 × 高速阈值计算，正常链路上由时间结束预热。验证：新增用例断言 300 Mbps 模拟链路的预热持续到配置时长，而不是提前结束。
- [ ] 1.2 `candidate-measurement.ts` 的 `stabilize()`：`sliceBytes` 取安全帽与剩余预算的较小者；`deadlineMs` 取 `min(batch.deadlineMs, startedAt + warmupMs)`。
- [ ] 1.3 `roundBudgetMs()`：稳定期部分改用生效的预热配置值，不再用常量。验证：用例断言配置 3000 ms 时整轮上限比默认值大 3000 ms（两个方向各一次）。

## 2. 预热时长可配置

- [ ] 2.1 新增 `readWarmupMs(raw: unknown)`：只认正整数，缺失/非法/≤0 回落 `1500`，越界夹到 `[400, 5000]`。放在 `candidate-round-contract.ts`，与常量同居。
- [ ] 2.2 读取 `import.meta.env.VITE_PRECISION_SPEED_WARMUP_MS`，先探测 `import.meta.env` 是否存在，与 `network-diagnostics.ts` 写法一致。
- [ ] 2.3 用例覆盖：`undefined` / `''` / `'abc'` / `'0'` / `'-100'` / `'1500'` / `'10'` / `'99999'`。
- [ ] 2.4 `.env.example` 或对应配置说明补上该键，注明默认值与范围。

## 3. 实时读数连续性

- [ ] 3.1 `src/features/speed-test/home/v1-round.ts`：删除 `READING_MIN_WINDOW_MS` 的「必须凑满一秒」判据，改为「新样本时间 > 锚点时间」即可发布。验证：用例断言间隔 300 ms 的两个样本也发布读数。
- [ ] 3.2 增加 `lastReadingAt` 与保持期（2 × `READING_INTERVAL_MS`）：有有效读数后，空档期内保留读数；只有超过保持期才回落占位。
- [ ] 3.3 进入新方向仍先清空读数与锚点（`enter()` 已实现），补用例锁定。
- [ ] 3.4 用例：模拟「样本间隔 300 ms / 800 ms / 1500 ms」三种序列，断言读数序列连续且最后一个值不回落到占位。

## 4. 结算口径不动

- [ ] 4.1 核对 `readDirection` 与 `measurement-adapter.ts` 的 `elapsedMs` 均以正式窗口起点计算，预热不进入任何结算字段。验证：现有回归用例仍通过。
- [ ] 4.2 保留既有回归用例「三段 421.9/7820.2/840.7 ms → 27.71 Mbps 且 ≠ 847 Mbps」。

## 5. 文档

- [ ] 5.1 更新 `docs/product/precision-speed.md`「一次测速怎么进行」：预热时长可配置，默认 1.5 秒；实时读数改为尽快出现并保持连续。
- [ ] 5.2 整轮墙钟示例（当前写 40.7 秒）按默认预热 1.5 秒重算，若数值变化则同步。
- [ ] 5.3 记录 `VITE_PRECISION_SPEED_WARMUP_MS` 与现有 `VITE_PRECISION_SPEED_*` 诊断开关并列。
