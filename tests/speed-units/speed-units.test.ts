import type { SpeedUnit } from '../../src/features/speed-units/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 固定用例需通过 Node 自带运行器执行，保持零测试依赖。
import { test } from 'node:test'
import { createSpeedUnitPreference, DEFAULT_SPEED_UNIT, formatLatency, formatSpeed } from '../../src/features/speed-units/index.ts'

test('速率按查看者选择换算，最多显示两位小数', () => {
  assert.equal(formatSpeed(8), '8 Mbps')
  assert.equal(formatSpeed(8, 'MB/s'), '1 MB/s')
  assert.equal(formatSpeed(80.6, 'MB/s'), '10.08 MB/s')
  assert.equal(formatSpeed(1.004), '1 Mbps')
  assert.equal(formatSpeed(1.005), '1.01 Mbps')
  assert.equal(formatSpeed(1.2), '1.2 Mbps')
  assert.equal(formatSpeed(19.995), '20 Mbps')
})

test('按换算后的速率判断极小正值，零值正常显示', () => {
  assert.equal(formatSpeed(0.0099), '小于 0.01 Mbps')
  assert.equal(formatSpeed(0.01), '0.01 Mbps')
  assert.equal(formatSpeed(0.0799, 'MB/s'), '小于 0.01 MB/s')
  assert.equal(formatSpeed(0.08, 'MB/s'), '0.01 MB/s')
  assert.equal(formatSpeed(Number.MIN_VALUE, 'MB/s'), '小于 0.01 MB/s')
  assert.equal(formatSpeed(0, 'MB/s'), '0 MB/s')
})

test('延迟以整数毫秒显示，缺失或无效的指标显示占位符', () => {
  assert.equal(formatLatency(0), '0 ms')
  assert.equal(formatLatency(12.49), '12 ms')
  assert.equal(formatLatency(12.5), '13 ms')
  for (const value of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(formatSpeed(value), '—')
    assert.equal(formatLatency(value), '—')
  }
})

test('使用同一份偏好更新显示，从存储恢复单位并保留原始读数', () => {
  let saved: unknown
  const storage = {
    read: () => saved,
    write: (unit: SpeedUnit) => {
      saved = unit
    },
  }
  const preference = createSpeedUnitPreference(storage)
  const rawMbps = 80.6
  const display = () => formatSpeed(rawMbps, preference.getUnit())
  assert.equal(display(), '80.6 Mbps')

  const updates: string[] = []
  const unsubscribe = preference.subscribe(() => updates.push(display()))
  preference.setUnit('MB/s')
  preference.setUnit('MB/s')
  assert.deepEqual(updates, ['10.08 MB/s'])
  assert.equal(rawMbps, 80.6)
  assert.equal(createSpeedUnitPreference(storage).getUnit(), 'MB/s')

  unsubscribe()
  preference.setUnit('Mbps')
  assert.deepEqual(updates, ['10.08 MB/s'])
  assert.equal(createSpeedUnitPreference(storage).getUnit(), 'Mbps')
})

test('存储缺失、损坏或读取失败时使用默认单位', () => {
  const inMemory = createSpeedUnitPreference()
  assert.equal(inMemory.getUnit(), DEFAULT_SPEED_UNIT)
  inMemory.setUnit('MB/s')
  assert.equal(inMemory.getUnit(), 'MB/s')

  for (const saved of [undefined, '', null, 1, { unit: 'MB/s' }, 'mb/s']) {
    assert.equal(createSpeedUnitPreference({ read: () => saved, write: () => {} }).getUnit(), 'Mbps')
  }

  const preference = createSpeedUnitPreference({
    read() {
      throw new Error('读取失败')
    },
    write: () => {},
  })
  assert.equal(preference.getUnit(), 'Mbps')
})

test('写入失败时保留当前选择并通知订阅方，再次选择时可重试保存', () => {
  let saved: SpeedUnit = 'Mbps'
  let writeFails = true
  const storage = {
    read: () => saved,
    write(unit: SpeedUnit) {
      if (writeFails) {
        throw new Error('写入失败')
      }
      saved = unit
    },
  }
  const preference = createSpeedUnitPreference(storage)
  const updates: SpeedUnit[] = []
  preference.subscribe(() => updates.push(preference.getUnit()))

  preference.setUnit('MB/s')
  assert.equal(saved, 'Mbps')
  assert.equal(preference.getUnit(), 'MB/s')
  assert.deepEqual(updates, ['MB/s'])

  writeFails = false
  preference.setUnit('MB/s')
  assert.equal(saved, 'MB/s')
  assert.deepEqual(updates, ['MB/s'])
})
