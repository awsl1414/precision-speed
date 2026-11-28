import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 使用项目指定 Node 版本的测试运行器，广告宿主测试无需安装平台模拟依赖。
import { test } from 'node:test'
import { createInlineAdHost, createInlineAdLayoutTracker, getInlineAdScrollTarget } from '../../src/features/advertising/ui/inline-ad-host.ts'
import { readWechatInlineAdScroller } from '../../src/platform/wechat/advertising-scroll.ts'
import { getWechatInlineAdUnit, readWechatInlineAdEvent } from '../../src/platform/wechat/advertising.ts'

const ready = { contentReady: true, operationActive: false, speedTestActive: false }
const near = { anchorTop: 300, height: 600 }
const passed = { anchorTop: -20, height: 600 }
const far = { anchorTop: 1201, height: 600 }
const collapsed = { requestId: null, visible: false }

function fixture() {
  const unitId = getWechatInlineAdUnit('history', { history: ' fixture-unit ' })
  const host = createInlineAdHost('history')
  const context = { ...ready, validItemCount: 5 }
  host.updateContext(context)

  function receive(type: string, requestId: number) {
    const event = readWechatInlineAdEvent(type)
    assert.ok(event)
    return host.handlePlatformEvent(event, requestId)
  }

  return { host, context, unitId, receive }
}

test('仅为当前页面读取显式 ID，未配置或纯空白时保持折叠', () => {
  const host = createInlineAdHost('about')
  host.updateContext(ready)

  for (const units of [undefined, {}, { history: 'fixture-unit' }, { about: '   ' }]) {
    assert.deepEqual(host.measure(near, getWechatInlineAdUnit('about', units)), collapsed)
  }
})

test('只有业务就绪、无阻塞且测得锚点接近时才挂载，加载期间保持折叠', () => {
  const { host, context, unitId } = fixture()

  host.updateContext({ ...context, validItemCount: 4 })
  assert.deepEqual(host.measure(near, unitId), collapsed)
  host.updateContext({ ...context, speedTestActive: true })
  assert.deepEqual(host.measure(near, unitId), collapsed)
  host.updateContext(context)
  assert.deepEqual(host.measure(null, unitId), collapsed)
  assert.deepEqual(host.measure(far, unitId), collapsed)
  assert.deepEqual(host.measure(passed, unitId), collapsed)
  assert.deepEqual(host.measure(near, unitId), { requestId: 1, visible: false })
  assert.deepEqual(host.measure(near, unitId), { requestId: 1, visible: false })
})

test('素材返回时以新坐标判定，越过后延迟到回滚，展示后随正文滚动', () => {
  const { host, unitId, receive } = fixture()
  host.measure(near, unitId)
  assert.equal(receive('load', 12), null)
  assert.deepEqual(receive('load', 1), { requestId: 1, visible: false })
  assert.deepEqual(host.measure(passed, unitId), { requestId: 1, visible: false })
  assert.deepEqual(host.measure(near, unitId), { requestId: 1, visible: true })
  assert.deepEqual(host.measure(passed, unitId), { requestId: 1, visible: true })
  assert.equal(receive('load', 1), null)
})

test('暂停期间的素材可缓存，操作和测速结束后复用，旧坐标不会导致插入', () => {
  const { host, context, unitId, receive } = fixture()
  host.measure(near, unitId)
  const hidden = { requestId: 1, visible: false }
  const visible = { requestId: 1, visible: true }

  assert.deepEqual(host.updateContext({ ...context, operationActive: true }), hidden)
  assert.deepEqual(receive('load', 1), hidden)
  assert.deepEqual(host.measure(near, unitId), hidden)
  assert.deepEqual(host.updateContext({ ...context, speedTestActive: true }), hidden)
  assert.deepEqual(host.measure(near, unitId), hidden)
  assert.deepEqual(host.updateContext(context), hidden)
  assert.deepEqual(host.measure(passed, unitId), hidden)
  assert.deepEqual(host.measure(near, unitId), visible)
  assert.deepEqual(host.updateContext({ ...context, speedTestActive: true }), hidden)
  assert.deepEqual(host.updateContext(context), hidden)
  assert.deepEqual(host.measure(near, unitId), visible)
})

for (const nativeEvent of ['error', 'close', 'hide']) {
  test(`${nativeEvent} 回调终止本次停留，迟到素材和后续滚动均不补投`, () => {
    const { host, context, unitId, receive } = fixture()
    host.measure(near, unitId)
    receive('load', 1)
    assert.deepEqual(host.measure(near, unitId), { requestId: 1, visible: true })
    assert.deepEqual(receive(nativeEvent, 1), collapsed)
    assert.equal(receive('load', 1), null)
    host.updateContext({ ...context, contentReady: false })
    host.updateContext(context)
    assert.deepEqual(host.measure(near, unitId), collapsed)
  })
}

test('无填充和先于加载回调的关闭均折叠并拒绝迟到回调', () => {
  for (const nativeEvent of ['error', 'close']) {
    const { host, unitId, receive } = fixture()
    host.measure(near, unitId)
    assert.deepEqual(receive(nativeEvent, 1), collapsed)
    assert.equal(receive('load', 1), null)
    assert.deepEqual(host.measure(near, unitId), collapsed)
  }
})

test('高度变化给出窗口像素增量，收起时可使用最近的锚点信息补偿滚动', () => {
  const track = createInlineAdLayoutTracker()
  assert.equal(track(0, 300), null)
  assert.deepEqual(track(96, 240), { previousHeight: 0, height: 96, delta: 96, anchorTop: 240 })
  assert.equal(track(96, -180), null)
  assert.deepEqual(track(0, null), { previousHeight: 96, height: 0, delta: -96, anchorTop: -180 })
  assert.equal(track(0, null), null)
})

test('使用布局变化前的滚动偏移补偿上方高度变化，避免容器自动钳制后重复扣减', () => {
  const collapsed = { previousHeight: 120, height: 0, delta: -120, anchorTop: -400, scrollTopBefore: 900 }
  assert.equal(getInlineAdScrollTarget(collapsed), 780)
  assert.equal(getInlineAdScrollTarget({ ...collapsed, scrollTopBefore: 80 }), 0)
  assert.equal(getInlineAdScrollTarget({ ...collapsed, previousHeight: 120, height: 150, delta: 30 }), 930)
  for (const anchorTop of [null, 0, 220]) {
    assert.equal(getInlineAdScrollTarget({ ...collapsed, anchorTop }), null)
  }
  assert.equal(getInlineAdScrollTarget({ ...collapsed, scrollTopBefore: undefined }), null)
})

test('详情以固定写回复栏上沿截断可读视口，补偿仍使用原滚动偏移', async (t) => {
  const context = { scrollTo() {} }
  const scroller = { top: 100, height: 700, scrollTop: 540, node: context }
  let overlay: { top: number } | null = { top: 700 }
  let selectors: string[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'wx')
  t.after(() => {
    if (original) {
      Object.defineProperty(globalThis, 'wx', original)
    }
    else {
      Reflect.deleteProperty(globalThis, 'wx')
    }
  })
  Object.defineProperty(globalThis, 'wx', {
    configurable: true,
    value: {
      createSelectorQuery() {
        selectors = []
        return {
          select(selector: string) {
            selectors.push(selector)
            return { fields() {}, boundingClientRect() {} }
          },
          exec(callback: (results: unknown[]) => void) {
            callback(selectors.length === 1 ? [scroller] : [scroller, overlay])
          },
        }
      },
    },
  })

  const selector = '.community-page__scroll'
  const replyBar = '#public-post-reply-bar'
  assert.deepEqual(await readWechatInlineAdScroller(selector, replyBar), { ...scroller, height: 600 })
  assert.deepEqual(selectors, [selector, replyBar])
  assert.deepEqual(await readWechatInlineAdScroller(selector), scroller)
  overlay = null
  assert.equal(await readWechatInlineAdScroller(selector, replyBar), null)
})

test('社区分页跨过门槛后，滚动和刷新不会绕过操作暂停', () => {
  const host = createInlineAdHost('community')
  const unit = 'fixture-unit'
  host.updateContext({ ...ready, validItemCount: 2 })
  assert.deepEqual(host.measure(near, unit), collapsed)
  host.updateContext({ ...ready, validItemCount: 7, operationActive: true })
  assert.deepEqual(host.measure(near, unit), collapsed)
  host.updateContext({ ...ready, contentReady: false, validItemCount: 7, operationActive: true })
  assert.deepEqual(host.measure(passed, unit), collapsed)
  host.updateContext({ ...ready, validItemCount: 3, operationActive: true })
  assert.deepEqual(host.measure(near, unit), collapsed)
  host.updateContext({ ...ready, validItemCount: 3 })
  assert.deepEqual(host.measure(near, unit), { requestId: 1, visible: false })
})
