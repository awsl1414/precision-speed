import type { CloudPageV1 } from '../../../shared/cloud/index.ts'
import { WechatCloudError } from '../../platform/wechat/cloud.ts'
import { CommunityReadError } from './index.ts'

type PageStatus = 'loading' | 'refreshing' | 'loading-more' | 'ready' | 'first-error' | 'more-error'

export interface CommunityPageState<Item> {
  items: readonly Item[]
  status: PageStatus
  hasMore: boolean
}

export function createCommunityPager<Item>(
  read: (cursor?: string) => Promise<CloudPageV1<Item>>,
  identify: (item: Item) => string,
  onChange: (state: CommunityPageState<Item>, error?: unknown) => void,
) {
  let items: Item[] = []
  let status: PageStatus = 'loading'
  let nextCursor: string | null = null
  let asOfMs: number | undefined
  let revision = 0
  let disposed = false
  const seenCursors = new Set<string>()

  function publish(nextStatus: PageStatus, error?: unknown) {
    status = nextStatus
    onChange({ items, status, hasMore: nextCursor !== null }, error)
  }

  async function load(phase: 'loading' | 'refreshing' | 'loading-more', cursor?: string): Promise<void> {
    if (disposed) {
      return
    }
    if (phase === 'loading') {
      items = []
    }
    if (cursor === undefined) {
      nextCursor = null
      asOfMs = undefined
      seenCursors.clear()
    }
    const request = ++revision
    publish(phase)
    try {
      const page = await read(cursor)
      if (request !== revision) {
        return
      }
      if (cursor !== undefined && (page.asOfMs !== asOfMs || (page.nextCursor !== null && seenCursors.has(page.nextCursor)))) {
        throw new WechatCloudError('invalid-response')
      }

      const merged = cursor === undefined ? [] : items.slice()
      const ids = new Set(merged.map(identify))
      for (const item of page.items) {
        const id = identify(item)
        if (!ids.has(id)) {
          ids.add(id)
          merged.push(item)
        }
      }
      items = merged
      asOfMs = page.asOfMs
      nextCursor = page.nextCursor
      if (nextCursor !== null) {
        seenCursors.add(nextCursor)
      }
      publish('ready')
    }
    catch (error) {
      if (request !== revision) {
        return
      }
      if (cursor !== undefined && error instanceof CommunityReadError && error.code === 'CURSOR_INVALID') {
        await load('refreshing')
        return
      }
      publish(cursor === undefined ? 'first-error' : 'more-error', error)
    }
  }

  function refresh(): Promise<void> {
    return status === 'refreshing' ? Promise.resolve() : load('refreshing')
  }

  function loadMore(): Promise<void> {
    if (nextCursor === null || (status !== 'ready' && status !== 'more-error')) {
      return Promise.resolve()
    }
    return load('loading-more', nextCursor)
  }

  function dispose() {
    disposed = true
    revision++
  }

  return { reset: () => load('loading'), refresh, loadMore, dispose }
}
