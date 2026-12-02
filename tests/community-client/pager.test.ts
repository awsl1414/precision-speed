import type { CloudPageV1 } from '../../shared/cloud/index.ts'
import type { PostSummary } from '../../src/features/community/index.ts'
import type { CommunityPageState } from '../../src/features/community/pager.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 复用项目的 Node 内置测试运行器。
import { test } from 'node:test'
import { CommunityReadError } from '../../src/features/community/index.ts'
import { createCommunityPager } from '../../src/features/community/pager.ts'
import { page, postSummary } from './fixture.ts'

function createFixture(read: (cursor?: string) => Promise<CloudPageV1<PostSummary>>) {
  const calls: (string | undefined)[] = []
  const snapshots: { state: CommunityPageState<PostSummary>, error: unknown }[] = []
  const pager = createCommunityPager((cursor) => {
    calls.push(cursor)
    return read(cursor)
  }, item => item.postId, (state, error) => snapshots.push({ state, error }))
  return { pager, calls, snapshots, latest: () => snapshots.at(-1)! }
}

test('分页保留服务端顺序，去掉页内和跨页重复 ID，锚点不一致时从第一页刷新恢复', async () => {
  const items = [postSummary('first'), postSummary('second'), postSummary('third')]
  let pageTwo = page([items[1], items[2]], null, 3000)
  const { pager, calls, latest } = createFixture(async cursor => cursor ? pageTwo : page([items[0], items[0], items[1]], 'second-page'))
  await pager.reset()
  assert.deepEqual(latest().state, { status: 'ready', items: items.slice(0, 2), hasMore: true })

  // 第二页的 asOfMs 与首屏不一致：续翻拿到的游标不属于同一快照，按游标失效
  // 从第一页刷新，而不是把不一致的页拼进列表。
  await pager.loadMore()
  assert.deepEqual(calls, [undefined, 'second-page', undefined])
  assert.deepEqual(latest().state, { status: 'ready', items: items.slice(0, 2), hasMore: true })

  pageTwo = page([items[1], items[2], items[2]])
  await Promise.all([pager.loadMore(), pager.loadMore()])
  assert.deepEqual(calls, [undefined, 'second-page', undefined, 'second-page'])
  assert.deepEqual(latest().state, { status: 'ready', items, hasMore: false })
})

test('列表可越过无可见项目的中间页，重复游标触发刷新恢复', async () => {
  const { pager, calls, latest } = createFixture(async cursor => page([], cursor ?? 'scan-more'))
  await pager.reset()
  assert.deepEqual(latest().state, { status: 'ready', items: [], hasMore: true })
  // 重复游标与锚点不一致同属「续翻无效」，走同一条刷新恢复路径。
  await pager.loadMore()
  assert.deepEqual(calls, [undefined, 'scan-more', undefined])
  assert.deepEqual(latest().state, { status: 'ready', items: [], hasMore: true })
})

test('筛选切换和卸载不会提交较早的响应', async () => {
  const pending: ((value: CloudPageV1<PostSummary>) => void)[] = []
  const { pager, latest, snapshots } = createFixture(() => new Promise(resolve => pending.push(resolve)))
  const old = pager.reset()
  const selected = pager.reset()
  const newItems = [postSummary('broadband', { category: 'broadbandPlan' })]
  pending[1](page(newItems))
  await selected
  pending[0](page([postSummary('network')]))
  await old
  assert.deepEqual(latest().state.items, newItems)

  const refreshing = pager.refresh()
  const beforeUnload = snapshots.length
  pager.dispose()
  pending[2](page([]))
  await refreshing
  assert.equal(snapshots.length, beforeUnload)
})

test('刷新保留已知内容和失败重试能力，放弃先前的分页结果和游标', async () => {
  let finishOldPage!: (value: CloudPageV1<PostSummary>) => void
  const initialItems = [postSummary('initial')]
  const refreshedItems = [postSummary('refreshed')]
  let initialReads = 0
  const { pager, calls, latest } = createFixture(async (cursor) => {
    if (cursor) {
      return new Promise(resolve => finishOldPage = resolve)
    }
    initialReads++
    if (initialReads === 2) {
      throw new CommunityReadError('UNAVAILABLE')
    }
    return initialReads === 1 ? page(initialItems, 'old') : page(refreshedItems, 'new')
  })
  await pager.reset()
  const loadingMore = pager.loadMore()
  await pager.refresh()
  assert.deepEqual(latest().state, { status: 'first-error', items: initialItems, hasMore: false })
  await pager.loadMore()
  await pager.refresh()
  finishOldPage(page([postSummary('stale')]))
  await loadingMore
  assert.deepEqual(calls, [undefined, 'old', undefined, undefined])
  assert.deepEqual(latest().state, { status: 'ready', items: refreshedItems, hasMore: true })
})

test('游标过期自动从当前筛选的第一页恢复', async () => {
  const first = postSummary('old')
  const replacement = postSummary('new')
  let initialReads = 0
  const { pager, calls, latest } = createFixture(async (cursor) => {
    if (cursor) {
      throw new CommunityReadError('CURSOR_INVALID')
    }
    initialReads++
    return initialReads === 1 ? page([first], 'expired') : page([replacement], null, 4000)
  })
  await pager.reset()
  await pager.loadMore()
  assert.deepEqual(calls, [undefined, 'expired', undefined])
  assert.deepEqual(latest().state, { status: 'ready', items: [replacement], hasMore: false })
})
