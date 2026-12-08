# Tasks

## 1. 节拍常量与配置

- [x] 1.1 `src/features/speed-test/home/v1-round.ts`：新增 `READING_INTERVAL_DEFAULT_MS = 1_000`、`READING_INTERVAL_MIN_MS = 250`、`READING_INTERVAL_MAX_MS = 5_000`，删除 `READING_HOLD_BASE_MS` 与 `READING_HOLD_MS` 两个常量。
- [x] 1.2 新增 `readReadingIntervalMs(raw: unknown)`：只认正整数，缺失/非法/≤0 回落 1000，越界钳制。放在 `v1-round.ts` 或 `candidate-round-contract.ts`（与 `readWarmupMs` 同居更一致，按你的判断选一处并说明）。
- [x] 1.3 读 `import.meta.env.VITE_PRECISION_SPEED_READING_INTERVAL_MS`，先探测 `import.meta.env` 是否存在。
- [x] 1.4 导出生效值 `CONFIGURED_READING_INTERVAL_MS`，保持期改为 `2 ×` 该值。
- [x] 1.5 `env.d.ts` 补 `readonly VITE_PRECISION_SPEED_READING_INTERVAL_MS?: string`。
- [x] 1.6 `.env.example` 补该键，注明默认值与区间。

## 2. 节拍实现

- [x] 2.1 `Run` 增加节拍状态：`readingTick?: () => void`（撤销句柄）、`readingPendingBytes`/`readingPendingAt`（本拍最新样本）。
- [x] 2.2 首样本路径：立即发布（沿用适配器耗时做窗口），随后 `armReadingTick()`。
- [x] 2.3 `report()` 的后续样本路径：只更新 pending，不发布；节拍到点再结算。
- [x] 2.4 节拍到点：用 `(pendingBytes - anchorBytes) / (pendingAt - anchorAt)` 发布；把锚点移到 pending；若本拍无新样本则不发布、不清空读数。
- [x] 2.5 `enter()` 清掉节拍定时器与 pending。
- [x] 2.6 保持期：由节拍到点重新挂载，空档超过 `2 × 节拍` 才回占位。保持上一轮「空档后重新立锚点、多等一条样本」的做法，避免把空档字节除进小窗口。

## 3. 延迟阶段同口径

- [x] 3.1 `publishSample()` 改为受节拍约束：采样值即时记录到 `run.reading`，但 `publishRunning` 走节拍。
- [x] 3.2 确认延迟阶段结束后进入下载阶段时，节拍被 `enter()` 正确重置。

## 4. 用例

- [x] 4.1 节拍内多个样本只发布一次：模拟 1 秒内 30 个样本，断言 `publishRunning` 调用次数 ≤ 2（首样本 + 一拍）。
- [x] 4.2 节拍结算正确：一拍内累计 10 MB、耗时 1000 ms，读数约 80 Mbps。
- [x] 4.3 首样本立即发布，不等满一拍。
- [x] 4.4 配置解析：`undefined` / `''` / `'abc'` / `'0'` / `'-100'` / `'1000'` / `'100'` / `'99999'`。
- [x] 4.5 保持期 = `2 × 节拍`：节拍配置 500 ms 时，空档 1200 ms 回占位、900 ms 不回。
- [x] 4.6 延迟阶段三次采样在同一节拍内只刷新一次。
- [x] 4.7 既有回归用例「三段 421.9/7820.2/840.7 ms → 27.71 Mbps 且 ≠ 847 Mbps」仍通过。

## 5. 文档

- [x] 5.1 `docs/product/precision-speed.md`「一次测速怎么进行」：把上一轮写的「第一条样本到达即发布读数，之后每条新样本都刷新」改为「首条样本立即出现，之后固定每秒刷新一次，可配置」。
- [x] 5.2 记录 `VITE_PRECISION_SPEED_READING_INTERVAL_MS` 与其它 `VITE_PRECISION_SPEED_*` 并列。

## 6. 自检

- [x] 6.1 `node --test tests/`（基线 694 / 649 pass / 45 skipped / 0 fail）
- [x] 6.2 `pnpm typecheck`
- [x] 6.3 `pnpm lint`（基线 0 error、10 warning）
- [x] 6.4 `pnpm spec`
- [x] 6.5 `pnpm build` 并确认注入值进入产物

## 实施记录（协调方补录）

工位 `throttle-live-reading` 交付 `cf2875a`，基于 `005affb`。协调方验收：

| 检查                 | 结果                                                             |
| -------------------- | ---------------------------------------------------------------- |
| `node --test tests/` | 704 tests / 659 pass / 45 skipped / **0 fail**（基线 694 / 649） |
| `pnpm typecheck`     | 通过                                                             |
| `pnpm lint`          | 0 error / 10 warning（与基线一致）                               |
| `pnpm spec`          | 21 / 21                                                          |
| `pnpm build`         | 成功，注入 2000 时产物携带该值                                   |

发布频率量化（工位用真实会话驱动 10 秒）：

| 每秒样本数 | 修复前发布次数 | 修复后 |
| ---------- | -------------- | ------ |
| 1          | 10             | 9–10   |
| 3          | 30             | 9–10   |
| 10         | 100            | 9–10   |
| 30         | 300            | 9–10   |
| 60         | 600            | 9–10   |

节拍与保持期合并为同一个定时器（工位判断），拍内只留最后一条样本、按累计字节相减计入，降频不丢字节。
`tests/speed-test-measurement/live-progress.test.ts` 的两条断言由 `[23,23,23]→[23]`、`14→2` 是本次要移除的行为本身，属必要改动。
