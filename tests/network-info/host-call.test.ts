import type { HostReply } from '../../src/platform/wechat/host-call.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { callHost } from '../../src/platform/wechat/host-call.ts'

/**
 * 宿主 `fail` 回执里带 `errCode` 的实际形状。类型声明（`GeneralCallbackResult`）只有 `errMsg`，
 * 因此用例用带 `errCode` 的对象模拟真机回执，不依赖类型声明是否跟上宿主行为。
 */
function failedWith(result: Record<string, unknown>): Promise<HostReply<never>> {
  return callHost<never>(
    () => {},
    handlers => handlers.fail(result as unknown as WechatMiniprogram.GeneralCallbackResult),
  )
}

test('失败回执逐字保留有限数字 errCode 与 errMsg', async () => {
  assert.deepEqual(await failedWith({ errMsg: 'getConnectedWifi:fail', errCode: 12010 }), {
    status: 'failed',
    errMsg: 'getConnectedWifi:fail',
    errCode: 12010,
  })
  assert.deepEqual(await failedWith({ errMsg: 'startWifi:fail', errCode: 12005 }), {
    status: 'failed',
    errMsg: 'startWifi:fail',
    errCode: 12005,
  })
  // 0 与负数同样是有限数字：是否可信由调用方判断，包装层不替宿主筛掉具体码位。
  assert.deepEqual(await failedWith({ errMsg: 'fail', errCode: 0 }), {
    status: 'failed',
    errMsg: 'fail',
    errCode: 0,
  })
})

test('回执没有 errCode 时省略该字段，不填 0', async () => {
  const reply = await failedWith({ errMsg: 'setClipboardData:fail 系统限制' })
  assert.deepEqual(reply, { status: 'failed', errMsg: 'setClipboardData:fail 系统限制' })
  assert.equal('errCode' in reply, false, '缺失错误码不得补占位值')
})

test('非数字、NaN 与 Infinity 的错误码一律省略', async () => {
  for (const errCode of ['12010', null, undefined, {}, true, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const reply = await failedWith({ errMsg: 'getConnectedWifi:fail', errCode })
    assert.deepEqual(reply, { status: 'failed', errMsg: 'getConnectedWifi:fail' }, `${String(errCode)} 不能当成错误码`)
    assert.equal('errCode' in reply, false, `${String(errCode)} 不能当成错误码`)
  }
})

test('同步抛错归为 failed 并保留原因，不带错误码', async () => {
  const reply = await callHost<never>(() => {}, () => {
    throw new Error('no such function')
  })
  assert.deepEqual(reply, { status: 'failed', errMsg: 'no such function' })
})

test('成功与其余非成功回执不受错误码扩展影响', async () => {
  const value = { networkType: 'wifi' }
  assert.deepEqual(
    await callHost(() => {}, handlers => handlers.success(value)),
    { status: 'ok', value },
  )
  assert.deepEqual(
    await callHost(undefined, () => assert.fail('能力缺失时不得调用宿主')),
    { status: 'unsupported' },
  )
  assert.deepEqual(
    await callHost(() => {}, handlers => handlers.success(value), () => false),
    { status: 'empty' },
  )
})
