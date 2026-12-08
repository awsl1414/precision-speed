import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CONFIGURED_WARMUP_MS,
  readWarmupMs,
  WARMUP_BYTES_PER_MS,
  WARMUP_DEFAULT_MS,
  WARMUP_MAX_MS,
  WARMUP_MIN_MS,
  warmupCapBytes,
} from '../../src/features/speed-test/candidate-round-contract.ts'

/*
 * 预热时长是构建期配置（`VITE_PRECISION_SPEED_WARMUP_MS`），只认正整数。缺失、非法与非正
 * 一律回落默认值；越界夹到区间边界而不报错——预热时长不影响读数正确性，夹边比让构建失败
 * 有用。这组用例钉住解析本身，以及「字节额度只是安全帽」的换算。
 */

test('预热时长只认正整数：缺失、非法与非正回落默认值', () => {
  for (const raw of [undefined, null, '', '   ', 'abc', '0', '-100', '0.5', 'NaN', Number.NaN, Number.POSITIVE_INFINITY, true, {}]) {
    assert.equal(readWarmupMs(raw), WARMUP_DEFAULT_MS, `输入 ${String(raw)} 应回落默认值`)
  }
})

test('合法正整数原样采用', () => {
  assert.equal(readWarmupMs('1500'), 1_500)
  assert.equal(readWarmupMs('2000'), 2_000)
  // 数值形状同样接受：日后若改成从契约对象下发，不必再改解析。
  assert.equal(readWarmupMs(3_000), 3_000)
})

test('越界值夹到区间边界，不报错', () => {
  assert.equal(WARMUP_MIN_MS, 400)
  assert.equal(WARMUP_MAX_MS, 5_000)
  assert.equal(readWarmupMs('10'), WARMUP_MIN_MS)
  assert.equal(readWarmupMs('99999'), WARMUP_MAX_MS)
  assert.equal(readWarmupMs(WARMUP_MIN_MS), WARMUP_MIN_MS)
  assert.equal(readWarmupMs(WARMUP_MAX_MS), WARMUP_MAX_MS)
})

test('未注入配置时生效值就是默认值', () => {
  // node:test 以纯 Node 加载时没有 `import.meta.env`，读取路径必须先探测再读，不能抛错。
  assert.equal(WARMUP_DEFAULT_MS, 1_500)
  assert.equal(CONFIGURED_WARMUP_MS, WARMUP_DEFAULT_MS)
})

test('字节安全帽按「预热时长 × 高速阈值」放大，远超该时长内真实能收到的字节', () => {
  // 300 Mbps = 37 500 B/ms，默认 1.5 秒预热收到约 56.25 MB；安全帽对此有三个数量级的余量，
  // 所以正常链路上永远由时间结束预热，而不会像旧的 512 KiB 那样在 14 ms 就把预热掐掉。
  const at300Mbps = 300_000_000 / 8 / 1_000 * WARMUP_DEFAULT_MS
  assert.equal(at300Mbps, 56_250_000)
  assert.ok(warmupCapBytes(WARMUP_DEFAULT_MS) > at300Mbps * 50)

  // 换算系数按「万兆（10 Gbps = 1.25 MB/ms）再留一倍余量」取 2.5 MB/ms，因此含万兆在内的
  // 正常链路都由时间结束预热，安全帽只在 20 Gbps 以上触发。
  assert.equal(WARMUP_BYTES_PER_MS, 2_500_000)
  assert.ok(warmupCapBytes(1_000) > 10_000_000_000 / 8 / 1_000 * 1_000)

  // 上限配置下的安全帽仍受该方向字节预算封顶（预算 10 GB 时安全帽更大，故取预算）。
  assert.equal(warmupCapBytes(WARMUP_MAX_MS), 12_500_000_000)

  // 非正或非整数时长不产生安全帽：调用方会先按配置值解析，这里只钉住不会算出负数或 NaN。
  assert.equal(warmupCapBytes(0), 0)
  assert.equal(warmupCapBytes(-1), 0)
  assert.equal(warmupCapBytes(1.5), 0)
})
