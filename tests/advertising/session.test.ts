import type { AdvertisingInput, AdvertisingSession } from '../../src/features/advertising/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 使用项目指定 Node 版本内置的测试运行器，避免为固定输入验证引入测试依赖。
import { test } from 'node:test'
import { createAdvertisingSession } from '../../src/features/advertising/index.ts'

const readyInput: AdvertisingInput = {
  contentReady: true,
  operationActive: false,
  speedTestActive: false,
  viewport: { anchorTop: 100, height: 600 },
}

function beginLoad(session: AdvertisingSession) {
  const request = session.beginLoad()
  assert.ok(request)
  return request
}

for (const [page, count] of [
  ['ranking', 3],
  ['community', 3],
  ['topic', 3],
  ['publicPost', 2],
  ['history', 5],
] as const) {
  test(`${page} 按当前有效内容计数检查广告位门槛`, () => {
    const session = createAdvertisingSession(page)
    assert.deepEqual(session.placement, { after: 'item', count })
    assert.equal(session.update(readyInput).canLoad, false)
    assert.equal(session.update({ ...readyInput, validItemCount: count - 1 }).canLoad, false)
    assert.equal(session.beginLoad(), null)
    assert.equal(session.update({ ...readyInput, validItemCount: count }).canLoad, true)
    const request = beginLoad(session)
    assert.equal(session.handlePlatformEvent({ type: 'loaded', request }).shouldShow, true)
    assert.equal(session.update({ ...readyInput, validItemCount: count - 1 }).shouldShow, false)
    const recovered = session.update({ ...readyInput, validItemCount: count + 1 })
    assert.equal(recovered.shouldShow, true)
    assert.equal(recovered.canLoad, false)
  })
}

for (const [page, after] of [
  ['speedTest', 'speedTestContent'],
  ['about', 'faq'],
] as const) {
  test(`${page} 由主内容就绪状态开启固定广告位`, () => {
    const session = createAdvertisingSession(page)
    assert.deepEqual(session.placement, { after })
    assert.equal(session.beginLoad(), null)
    assert.equal(session.update({ ...readyInput, contentReady: false }).canLoad, false)
    assert.equal(session.update(readyInput).canLoad, true)
  })
}

test('公开详情在配图待重试或正文不可用时收起广告，并保留已就绪素材', () => {
  const session = createAdvertisingSession('publicPost')
  const detail = { ...readyInput, validItemCount: 2 }
  assert.equal(session.update({ ...detail, hasPendingImageRetry: true }).canLoad, false)
  assert.equal(session.update({ ...detail, contentReady: false }).canLoad, false)
  session.update(detail)
  const request = beginLoad(session)
  assert.equal(session.handlePlatformEvent({ type: 'loaded', request }).shouldShow, true)

  assert.deepEqual(session.update({ ...detail, hasPendingImageRetry: true }), {
    status: 'ready',
    paused: true,
    canLoad: false,
    shouldShow: false,
  })
  assert.equal(session.update({ ...detail, contentReady: false }).shouldShow, false)
  assert.equal(session.update(detail).shouldShow, true)
  assert.equal(session.beginLoad(), null)
})

test('视口顶部和底部下一屏的边界均允许加载', () => {
  const session = createAdvertisingSession('about')
  for (const [anchorTop, canLoad] of [
    [-1, false],
    [0, true],
    [600, true],
    [1200, true],
    [1201, false],
  ] as const) {
    assert.equal(session.update({ ...readyInput, viewport: { anchorTop, height: 600 } }).canLoad, canLoad)
  }

  for (const viewport of [null, { anchorTop: 0, height: 0 }, { anchorTop: NaN, height: 600 }]) {
    assert.equal(session.update({ ...readyInput, viewport }).canLoad, false)
    assert.equal(session.beginLoad(), null)
  }
})

test('等待素材时没有占位，迟到素材从视口顶部返回后再插入', () => {
  const session = createAdvertisingSession('about')
  session.update(readyInput)
  const request = beginLoad(session)
  assert.equal(session.beginLoad(), null)
  assert.deepEqual(session.update({ ...readyInput, viewport: { anchorTop: -1, height: 600 } }), {
    status: 'loading',
    paused: false,
    canLoad: false,
    shouldShow: false,
  })
  assert.deepEqual(session.handlePlatformEvent({ type: 'loaded', request }), {
    status: 'ready',
    paused: false,
    canLoad: false,
    shouldShow: false,
  })
  assert.equal(session.update({ ...readyInput, viewport: { anchorTop: 1201, height: 600 } }).shouldShow, false)
  assert.equal(session.update({ ...readyInput, viewport: { anchorTop: 0, height: 600 } }).shouldShow, true)
  assert.equal(session.update({ ...readyInput, viewport: { anchorTop: -1, height: 600 } }).shouldShow, true)
  assert.equal(session.update({ ...readyInput, viewport: { anchorTop: 1201, height: 600 } }).shouldShow, true)

  assert.equal(session.update({ ...readyInput, viewport: null }).shouldShow, false)
  assert.equal(session.update({ ...readyInput, viewport: { anchorTop: -1, height: 600 } }).shouldShow, false)
  assert.equal(session.update(readyInput).shouldShow, true)
})

test('切页后继续使用同一测速状态，操作和测速全部结束后复用素材', () => {
  const speed = createAdvertisingSession('speedTest')
  const about = createAdvertisingSession('about')
  speed.update(readyInput)
  const request = beginLoad(speed)
  assert.equal(speed.handlePlatformEvent({ type: 'loaded', request }).shouldShow, true)

  const testing = { ...readyInput, speedTestActive: true }
  assert.equal(speed.update(testing).shouldShow, false)
  assert.equal(about.update(testing).canLoad, false)
  assert.equal(about.beginLoad(), null)
  assert.equal(speed.update({ ...testing, operationActive: true }).paused, true)
  assert.equal(speed.update({ ...readyInput, operationActive: true }).shouldShow, false)
  assert.equal(speed.update(readyInput).shouldShow, true)
  assert.equal(speed.beginLoad(), null)
  assert.equal(about.update(readyInput).canLoad, true)
})

test('操作期间到达的素材在恢复且锚点接近时才展示', () => {
  const session = createAdvertisingSession('about')
  session.update(readyInput)
  const request = beginLoad(session)
  assert.equal(session.update({ ...readyInput, operationActive: true }).paused, true)
  assert.equal(session.handlePlatformEvent({ type: 'loaded', request }).shouldShow, false)
  const scrolled = { ...readyInput, viewport: { anchorTop: -1, height: 600 } }
  assert.equal(session.update(scrolled).shouldShow, false)
  assert.equal(session.update(readyInput).shouldShow, true)
})

for (const loaded of [false, true]) {
  test(`素材${loaded ? '展示后失效' : '加载失败'}时在本次停留收起广告`, () => {
    const session = createAdvertisingSession('about')
    session.update(readyInput)
    const request = beginLoad(session)
    if (loaded) {
      session.handlePlatformEvent({ type: 'loaded', request })
    }

    assert.deepEqual(session.handlePlatformEvent({ type: 'failed', request }), {
      status: 'failed',
      paused: true,
      canLoad: false,
      shouldShow: false,
    })
    session.update({ ...readyInput, contentReady: false })
    assert.equal(session.update(readyInput).canLoad, false)
    assert.equal(session.handlePlatformEvent({ type: 'loaded', request }).shouldShow, false)
    assert.equal(session.beginLoad(), null)
    assert.equal(createAdvertisingSession('about').update(readyInput).canLoad, true)
  })
}

test('关闭后本次停留不补投，新停留可按条件申请', () => {
  const session = createAdvertisingSession('community')
  const community = { ...readyInput, validItemCount: 3 }
  session.update(community)
  const request = beginLoad(session)
  assert.equal(session.handlePlatformEvent({ type: 'closed', request }).status, 'loading')
  session.handlePlatformEvent({ type: 'loaded', request })
  assert.deepEqual(session.handlePlatformEvent({ type: 'closed', request }), {
    status: 'closed',
    paused: true,
    canLoad: false,
    shouldShow: false,
  })
  session.update({ ...community, validItemCount: 1 })
  assert.equal(session.update(community).canLoad, false)
  assert.equal(session.handlePlatformEvent({ type: 'loaded', request }).shouldShow, false)
  assert.equal(session.beginLoad(), null)
  assert.equal(createAdvertisingSession('community').update(community).canLoad, true)
})

test('已取消和其他停留的回调不改变当前素材状态', () => {
  const session = createAdvertisingSession('about')
  const otherSession = createAdvertisingSession('about')
  session.update(readyInput)
  otherSession.update(readyInput)
  const first = beginLoad(session)
  const other = beginLoad(otherSession)
  assert.equal(first.id, other.id)
  assert.equal(session.handlePlatformEvent({ type: 'failed', request: other }).status, 'loading')

  session.update({ ...readyInput, speedTestActive: true })
  assert.equal(session.handlePlatformEvent({ type: 'cancelled', request: first }).canLoad, false)
  assert.equal(session.update(readyInput).canLoad, true)
  const second = beginLoad(session)
  assert.equal(second.id, first.id + 1)
  assert.equal(session.handlePlatformEvent({ type: 'loaded', request: first }).status, 'loading')
  assert.equal(session.handlePlatformEvent({ type: 'loaded', request: second }).shouldShow, true)
  assert.equal(session.handlePlatformEvent({ type: 'cancelled', request: second }).shouldShow, true)
})
