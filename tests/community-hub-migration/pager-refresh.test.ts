import type { CommunityPageState } from '../../src/features/community/pager.ts'
import type { CursorPage } from '../../src/platform/hub/dto.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCommunityPager } from '../../src/features/community/pager.ts'

interface Reply {
  readonly replyId: string
}

const first = [{ replyId: 'r1' }, { replyId: 'r2' }]
const second = [{ replyId: 'r1' }, { replyId: 'r2' }, { replyId: 'r3' }]

/**
 * 回复列表的两次 `setData` 来源：分页器自己只会在 `loading` 时清空。
 * 这条用例把「沿用 pager 刷新」和「重建 pager」两种写法发布的帧记下来，
 * 用于说明详情页写完回复后为什么不要重建分页器。
 */
function recorder() {
  const frames: CommunityPageState<Reply>[] = []
  return {
    frames,
    onChange: (state: CommunityPageState<Reply>) => {
      frames.push({ items: [...state.items], status: state.status, hasMore: state.hasMore })
    },
  }
}

function reader(pages: Reply[][]) {
  let call = 0
  return (): Promise<CursorPage<Reply>> => {
    const items = pages[Math.min(call++, pages.length - 1)]
    return Promise.resolve({ items, nextCursor: null, asOfMs: 1 })
  }
}

test('沿用同一分页器刷新：先发带内容的 refreshing 帧，不清空列表', async () => {
  const log = recorder()
  const pager = createCommunityPager(reader([first, second]), item => item.replyId, log.onChange)
  await pager.reset()
  assert.deepEqual(log.frames.map(frame => frame.status), ['loading', 'ready'])
  log.frames.length = 0

  await pager.refresh()
  assert.deepEqual(log.frames.map(frame => frame.status), ['refreshing', 'ready'])
  assert.equal(log.frames[0].items.length, 2, '刷新帧保留原有回复，不出现空列表')
  assert.equal(log.frames[1].items.length, 3, '刷新完成后再替换为最新一页')
})

test('重建分页器会先发一帧空列表：写完内容后重取就会闪一下', async () => {
  const log = recorder()
  const read = reader([first, second])
  const firstPager = createCommunityPager(read, item => item.replyId, log.onChange)
  await firstPager.reset()
  log.frames.length = 0

  // 这正是详情页原来在每次 `keepContent` 重取时做的事：dispose 旧的分页器再新建一个 reset。
  firstPager.dispose()
  const rebuilt = createCommunityPager(read, item => item.replyId, log.onChange)
  await rebuilt.reset()
  assert.deepEqual(log.frames.map(frame => frame.status), ['loading', 'ready'])
  assert.equal(log.frames[0].items.length, 0, '重建后的第一帧是空列表，回复区因此先消失')
})
