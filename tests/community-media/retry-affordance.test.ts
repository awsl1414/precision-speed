import type { CommunityDraftImage } from '../../src/features/community-media/contracts.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retryableImageFailure } from '../../src/features/community-media/contracts.ts'

/*
 * 「重试上传」是恢复手段，不能给不可行动的失败。
 *
 * 发帖页的主按钮在 `retryableImages` 为真时才变成「重试上传」，而那个计算只走
 * `retryableImageFailure`——所以这个函数就是重试入口的唯一判据，断言它等于断言
 * 「有没有重试入口」，不只是断言文案。
 */

const failed = (cause?: CommunityDraftImage['cause']) => ({ status: 'failed', cause }) as const

test('可重试与未分类的失败才提供重试入口', () => {
  assert.equal(retryableImageFailure(failed('retryable')), true)
  // 分类缺失（未映射的原因、旧记录）按可重试处理：宁可多给一次机会，也不凭猜收走。
  assert.equal(retryableImageFailure(failed()), true)
})

test('不可行动的失败一律不提供重试入口', () => {
  // 未登录要去登录、图被拒要换图、版本未开启与自身缺陷用户做什么都没用。
  for (const cause of ['not-signed-in', 'rejected', 'unavailable', 'fault'] as const) {
    assert.equal(retryableImageFailure(failed(cause)), false, cause)
  }
})

test('非失败状态不参与重试入口判定', () => {
  for (const status of ['local', 'uploading', 'uploaded', 'bound'] as const) {
    assert.equal(retryableImageFailure({ status }), false, status)
  }
})

test('一组图里只要还有一张可重试，就仍提供重试入口', () => {
  // 与发帖页的 `retryableImages` 同一判据：`some(...)`，不是 `every(...)`。
  const images = [failed('fault'), failed('retryable')]
  assert.equal(images.some(retryableImageFailure), true)
})

test('一组图全是不可行动的失败时不给重试入口', () => {
  const images = [failed('unavailable'), failed('fault')]
  assert.equal(images.some(retryableImageFailure), false)
})
