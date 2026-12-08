import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CONFIGURED_READING_INTERVAL_MS,
  READING_INTERVAL_DEFAULT_MS,
  READING_INTERVAL_MAX_MS,
  READING_INTERVAL_MIN_MS,
  readReadingIntervalMs,
} from '../../src/features/speed-test/candidate-round-contract.ts'

/*
 * 读数刷新节拍是构建期配置（`VITE_PRECISION_SPEED_READING_INTERVAL_MS`），只认正整数。
 * 规则与 `readWarmupMs` 一致：缺失、非法与非正回落默认值，越界夹到区间边界而不报错。
 * 这组用例钉住解析本身；节拍如何影响发布次数见 `tests/speed-test-home/live-reading.test.ts`。
 */

test('读数节拍只认正整数：缺失、非法与非正回落默认值', () => {
  for (const raw of [undefined, null, '', '   ', 'abc', '0', '-100', '0.5', 'NaN', Number.NaN, Number.POSITIVE_INFINITY, true, {}]) {
    assert.equal(readReadingIntervalMs(raw), READING_INTERVAL_DEFAULT_MS, `输入 ${String(raw)} 应回落默认值`)
  }
})

test('合法正整数原样采用', () => {
  assert.equal(readReadingIntervalMs('500'), 500)
  assert.equal(readReadingIntervalMs('2000'), 2_000)
  // 数值形状同样接受：日后若改成从契约对象下发，不必再改解析。
  assert.equal(readReadingIntervalMs(750), 750)
})

test('越界值夹到区间边界，不报错', () => {
  assert.equal(READING_INTERVAL_DEFAULT_MS, 1_000)
  assert.equal(READING_INTERVAL_MIN_MS, 250)
  assert.equal(READING_INTERVAL_MAX_MS, 5_000)
  assert.equal(readReadingIntervalMs('10'), READING_INTERVAL_MIN_MS)
  assert.equal(readReadingIntervalMs('99999'), READING_INTERVAL_MAX_MS)
  assert.equal(readReadingIntervalMs(READING_INTERVAL_MIN_MS), READING_INTERVAL_MIN_MS)
  assert.equal(readReadingIntervalMs(READING_INTERVAL_MAX_MS), READING_INTERVAL_MAX_MS)
})

test('未注入配置时生效值就是默认值', () => {
  // node:test 以纯 Node 加载时没有 `import.meta.env`，读取路径必须先探测再读，不能抛错。
  assert.equal(CONFIGURED_READING_INTERVAL_MS, READING_INTERVAL_DEFAULT_MS)
})

test('保持期是节拍的 2 倍：区间边界对应 [500, 10000] ms', () => {
  // 保持期由 `home/v1-round.ts` 按 `2 × 生效节拍` 派生，这里只钉住这个换算关系，
  // 免得改动区间边界时把「空档多久回占位」静默带到意料之外的时长。
  assert.equal(2 * READING_INTERVAL_MIN_MS, 500)
  assert.equal(2 * READING_INTERVAL_DEFAULT_MS, 2_000)
  assert.equal(2 * READING_INTERVAL_MAX_MS, 10_000)
})
