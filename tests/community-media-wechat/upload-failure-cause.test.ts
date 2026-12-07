import assert from 'node:assert/strict'
import { test } from 'node:test'
import { causeOf, causeSuggestsRetry } from '../../src/platform/wechat/community-media-cause.ts'

/*
 * 这张映射表的唯一目的是「不要让用户对着做不了的事白等一次」。
 * 用例除了逐个断言映射结果，还要盯住两条最容易做错的：
 * - `invalid-request` 可行动，但行动是「换一张」而不是「重试」——同一张图重试必然同样失败；
 * - `invalid-response` / `unexpected-status` 是我们的缺陷，不能给「可以重试」这种虚假建议。
 */

test('每个平台原因都映射到确定的分类，没有遗漏', () => {
  const expected = {
    'auth-required': 'not-signed-in',
    'transport': 'retryable',
    'conflict': 'retryable',
    'expired': 'retryable',
    'upload-unconfirmed': 'retryable',
    'invalid-request': 'rejected',
    'not-configured': 'unavailable',
    'invalid-response': 'fault',
    'unexpected-status': 'fault',
    'aborted': undefined,
  } as const
  for (const [reason, cause] of Object.entries(expected)) {
    assert.equal(causeOf(reason as Parameters<typeof causeOf>[0]), cause, reason)
  }
})

test('只有可重试的分类才建议重试', () => {
  assert.equal(causeSuggestsRetry('retryable'), true)
  // 未登录要用户去登录，不是重试。
  assert.equal(causeSuggestsRetry('not-signed-in'), false)
  // 图被拒：重试同一张必然同样失败，应换图。
  assert.equal(causeSuggestsRetry('rejected'), false)
  // 版本未开启与我们的缺陷：用户做什么都没用，给「重试」就是虚假建议。
  assert.equal(causeSuggestsRetry('unavailable'), false)
  assert.equal(causeSuggestsRetry('fault'), false)
})

test('用户主动取消不产生失败分类，不该出现在失败提示里', () => {
  assert.equal(causeOf('aborted'), undefined)
})

test('四种短暂失败归到同一个可重试分类，不拆成四条文案', () => {
  // 对用户而言四种都是「再试一次」，拆开只会稀释重试这个建议。
  for (const reason of ['transport', 'conflict', 'expired', 'upload-unconfirmed'] as const) {
    assert.equal(causeOf(reason), 'retryable', reason)
  }
})
