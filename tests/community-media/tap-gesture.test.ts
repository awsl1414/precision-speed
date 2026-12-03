import assert from 'node:assert/strict'

import { test } from 'node:test'
import { isTapGesture, tapPoint, tapSlopPx } from '../../src/features/community-media/tap-gesture.ts'

test('落点不动的触摸算点击，横向或纵向滑动不算', () => {
  assert.equal(isTapGesture({ clientX: 100, clientY: 200 }, { clientX: 100, clientY: 200 }), true)
  assert.equal(isTapGesture({ clientX: 100, clientY: 200 }, { clientX: 100 + tapSlopPx, clientY: 200 - tapSlopPx }), true)
  assert.equal(isTapGesture({ clientX: 100, clientY: 200 }, { clientX: 100 + tapSlopPx + 1, clientY: 200 }), false)
  assert.equal(isTapGesture({ clientX: 100, clientY: 200 }, { clientX: 100, clientY: 200 + tapSlopPx + 1 }), false)
})

test('swiper 滑动整屏不会当作点击返回', () => {
  // 375 宽视口上滑过半屏，位移远大于容差。
  assert.equal(isTapGesture({ clientX: 320, clientY: 400 }, { clientX: 120, clientY: 400 }), false)
})

test('缺少触点时不触发点击返回', () => {
  assert.equal(isTapGesture(undefined, { clientX: 1, clientY: 1 }), false)
  assert.equal(isTapGesture({ clientX: 1, clientY: 1 }, undefined), false)
  assert.equal(tapPoint(undefined), undefined)
  assert.deepEqual(tapPoint({ clientX: 3, clientY: 4 }), { clientX: 3, clientY: 4 })
})
