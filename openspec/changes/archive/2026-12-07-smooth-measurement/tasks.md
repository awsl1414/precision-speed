# Tasks

## 1. 预热改为时长驱动

- [x] 1.1 `src/features/speed-test/candidate-round-contract.ts`：`STABILIZE_MAX_BYTES` 从「硬上限」降级为「安全帽」，按预热时长 × 高速阈值计算，正常链路上由时间结束预热。验证：新增用例断言 300 Mbps 模拟链路的预热持续到配置时长，而不是提前结束。
- [x] 1.2 `candidate-measurement.ts` 的 `stabilize()`：`sliceBytes` 取安全帽与剩余预算的较小者；`deadlineMs` 取 `min(batch.deadlineMs, startedAt + warmupMs)`。
- [x] 1.3 `roundBudgetMs()`：稳定期部分改用生效的预热配置值，不再用常量。验证：用例断言配置 3000 ms 时整轮上限比默认值大 3000 ms（两个方向各一次）。

## 2. 预热时长可配置

- [x] 2.1 新增 `readWarmupMs(raw: unknown)`：只认正整数，缺失/非法/≤0 回落 `1500`，越界夹到 `[400, 5000]`。放在 `candidate-round-contract.ts`，与常量同居。
- [x] 2.2 读取 `import.meta.env.VITE_PRECISION_SPEED_WARMUP_MS`，先探测 `import.meta.env` 是否存在，与 `network-diagnostics.ts` 写法一致。
- [x] 2.3 用例覆盖：`undefined` / `''` / `'abc'` / `'0'` / `'-100'` / `'1500'` / `'10'` / `'99999'`。
- [x] 2.4 `.env.example` 或对应配置说明补上该键，注明默认值与范围。

## 3. 实时读数连续性

- [x] 3.1 `src/features/speed-test/home/v1-round.ts`：删除 `READING_MIN_WINDOW_MS` 的「必须凑满一秒」判据，改为「新样本时间 > 锚点时间」即可发布。验证：用例断言间隔 300 ms 的两个样本也发布读数。
- [x] 3.2 增加 `lastReadingAt` 与保持期（2 × `READING_INTERVAL_MS`）：有有效读数后，空档期内保留读数；只有超过保持期才回落占位。
- [x] 3.3 进入新方向仍先清空读数与锚点（`enter()` 已实现），补用例锁定。
- [x] 3.4 用例：模拟「样本间隔 300 ms / 800 ms / 1500 ms」三种序列，断言读数序列连续且最后一个值不回落到占位。

## 4. 结算口径不动

- [x] 4.1 核对 `readDirection` 与 `measurement-adapter.ts` 的 `elapsedMs` 均以正式窗口起点计算，预热不进入任何结算字段。验证：现有回归用例仍通过。
- [x] 4.2 保留既有回归用例「三段 421.9/7820.2/840.7 ms → 27.71 Mbps 且 ≠ 847 Mbps」。

## 5. 文档

- [x] 5.1 已由协调方更新 `docs/product/precision-speed.md`：预热默认 1.5 秒、可由 `VITE_PRECISION_SPEED_WARMUP_MS` 调整（400–5000）、由时间结束；实时读数首条样本即发布、空档保留、超过 2 秒回占位。
- [x] 5.2 整轮墙钟示例重算：11 700 + 2×1 500 + 10 000 + 10 000 + 6 000 = 40 700 ms，与文档现值一致；另补「预热调大时整轮上限同步变大」。
- [x] 5.3 记录 `VITE_PRECISION_SPEED_WARMUP_MS` 与现有 `VITE_PRECISION_SPEED_*` 诊断开关并列。

> 5.1 / 5.2 落在 `docs/product/precision-speed.md`，该文件不在本工位可写路径内（协调方统一改）。
> 5.3 的代码侧说明已写入 `.env.example`（与两个诊断开关同一文件、同一段落风格）和
> `src/features/speed-test/CANDIDATE-CORE.md`；产品文档里的并列条目随 5.1 一并处理。
> 另需协调方补一行类型声明到 `env.d.ts`：`readonly VITE_PRECISION_SPEED_WARMUP_MS?: string`
> （该文件不在本工位可写路径内；Vite 的 `ImportMetaEnv` 带索引签名，缺它也不影响编译）。

## 实施记录：现在预热会跑多久

预热是时间窗，字节额度只是安全帽。安全帽 = `预热时长 × WARMUP_BYTES_PER_MS`，
`WARMUP_BYTES_PER_MS = 2_500_000`（2.5 MB/ms ≈ 20 Gbps：万兆 1.25 MB/ms 的两倍余量）。
默认 1500 ms 时安全帽 3.75 GB，仍受该方向字节预算封顶。

| 链路            | 速率           | 1500 ms 内收到 | 旧实现（512 KiB 上限） | 现在实际预热时长              |
| --------------- | -------------- | -------------- | ---------------------- | ----------------------------- |
| 300 Mbps        | 37 500 B/ms    | 56.25 MB       | 13.98 ms               | 1500 ms（由时间结束）         |
| 1 Gbps          | 125 000 B/ms   | 187.5 MB       | 4.19 ms                | 1500 ms（由时间结束）         |
| 2.5 Gbps        | 312 500 B/ms   | 468.75 MB      | 1.68 ms                | 1500 ms（由时间结束）         |
| 40 Gbps（异常） | 5 000 000 B/ms | 7.5 GB         | 0.10 ms                | 750 ms（安全帽 3.75 GB 先到） |

安全帽为什么取这个值：它只在「比万兆还快一倍」的链路、或宿主忽略 `deadlineMs` 持续回传时才先到，
所以正常链路（含万兆）一律由时间结束预热；同时它仍是兜底，单方向流量上限就是
`min(方向预算, 预热时长 × 2.5 MB)`。下限 400 ms 的理由是 TCP 慢启动退出口与无线调制切换要几个
往返才收敛，更短等于白花流量；上限 5000 ms 是因为更长的预热不再改善读数，只推高整轮墙钟
（默认预算下两个方向各一次，5000 会把 40.7 秒推到 47.7 秒）。

## 取舍与已知影响

- **读数抖动会变大，但没有加平滑。** 发布条件从「凑满 1000 ms」变成「新样本晚于锚点」，窗口从
  1 秒缩到相邻两个样本的间隔（直链分块通常几十到几百毫秒、节点段完成回调 0.1–1.3 秒），
  同样抖动的字节流在更短的窗口里换算出来的速率方差更大。没有引入滑动平均、指数平滑或二阶滤波：
  它们会把真实的速率变化（例如限速策略切换、干扰突增）压成渐变，与「显示当前速率」的目标冲突。
  代价是仪表盘数字更活跃；锚点每条样本都前移，所以变化是真实变化而不是累积误差。
- **首条读数用适配器自带的窗口。** 进入阶段到真正开口传输之间还夹着该方向的稳定期预热（默认
  1.5 秒），若拿「进入阶段的时刻」当锚点，首条读数会被除以「含预热」的窗口，读低一个量级。
  因此首条样本用适配器的耗时（它的起点就是本方向开始传输的时刻），后续样本改成墙钟增量。
  上行适配器的首条上报以首段回执为起点、字节含首段，开局读数会偏高（约 2 倍，随段数收敛），
  这是 `platform/wechat/measurement-adapter.ts` 既有的上报口径，不在本工位可写范围。
- **空档后重新立锚点需要多一条样本。** 保持期到期回落占位时把字节锚点一并丢掉，下一条样本
  只重新立锚点、再下一条才发布。这样做是为了不把空档里累计的字节除进一个小窗口（那会虚高）；
  代价是每次超过 2 秒的空档后，仪表盘要多等一个采样间隔才恢复读数。
- **命名。** `READING_INTERVAL_MS` 的语义已从「最小发布间隔」变成「保持期基准」，改名为
  `READING_HOLD_BASE_MS`，并派生 `READING_HOLD_MS = 2 × READING_HOLD_BASE_MS`；
  `READING_MIN_WINDOW_MS` 直接删除。常量为 `STABILIZE_*` 的那一组同理：`STABILIZE_MAX_MS` →
  `CONFIGURED_WARMUP_MS`（生效配置值）、`STABILIZE_MAX_BYTES` → `warmupCapBytes()`（安全帽）、
  `STABILIZE_MIN_BUDGET_BYTES` → `WARMUP_MIN_BUDGET_BYTES`、`STABILIZE_MIN_SLICE_MS` →
  `WARMUP_MIN_MS`（配置下限与剩余时间判据同一个值）。旧名不留别名，不存在双路径。
- **上行预算被预热占用。** 预热字节只从该方向预算里扣。Hub 默认上行 1 GB / 10 秒，等于
  800 Mbps 就会在窗口内用满预算：1 Gbps 上行预热吃掉 187.5 MB（18.75%），2.5 Gbps 上行吃掉
  468.75 MB（46.9%），后者会让正式窗口的字节额度先于时间用尽（`limited` 置位）。这是「预热
  不占时间窗」的直接后果；若要修，应改 Hub 下发预算或按实测速率缩短预热，不在本工位范围。
- **发布频率与渲染。** 每条样本都会 publish 一次（`SpeedTestRunningState.reading`），频率等于
  适配器回调频率：节点模式每秒 1–3 次，直链分块模式可能到每秒数十次。旧实现的整秒节流顺带
  压住了这个频率；现在若渲染层成为瓶颈，应在视图层合并（`ui/`、`home/v1-view.ts` 归另一工位），
  不要回退成丢弃样本。

## 验证记录

```sh
$ node --test tests/
ℹ tests 673        # 基线 662：新增 5 条预热配置用例 + 4 条预热时长用例 + 2 条读数连续性用例
ℹ pass 628         # 基线 617
ℹ fail 0           # 基线 0
ℹ skipped 45       # 基线 45

$ pnpm typecheck    # vue-tsc --noEmit -p .weapp-vite/tsconfig.app.json
EXIT=0

$ pnpm lint
✖ 10 problems (0 errors, 10 warnings)   # 与基线一致（0 error / 10 warning），本次未新增告警
```

关键回归单独复核：

```sh
$ node --test tests/speed-test-measurement/live-progress.test.ts
✔ 段间长等待计入分母：三段 421.9 / 7820.2 / 840.7 ms 的结算读数约 27.7 Mbps
ℹ tests 7 / pass 7 / fail 0
```

构建期配置确实会进入产物（`pnpm build` 后检查小程序分包产物）：

```sh
$ VITE_PRECISION_SPEED_WARMUP_MS=3000 pnpm build     # 构建成功 2285ms 左右
# 产物里运行时环境对象带上该键，值经 readWarmupMs 夹边后生效：
#   ...__weappViteImportMetaEnv=JSON.parse(`{...,"VITE_PRECISION_SPEED_WARMUP_MS":"3000",...}`)...
#   ===void 0?void 0:`3000`  → readWarmupMs(`3000`) === 3000
$ pnpm build                                          # 不注入时折叠成 undefined，回落 1500
```

新增用例所在：`tests/speed-test/warmup-config.test.ts`（预热配置解析与安全帽换算）、
`tests/speed-test-measurement/warmup.test.ts`（预热时长、安全帽兜底、预算不足跳过、预热失败按 0 计）、
`tests/speed-test-home/live-reading.test.ts`（首样本即发布、300/800/1500 ms 连续、保持期回落）。
