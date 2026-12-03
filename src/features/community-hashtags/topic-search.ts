import type { HubTask } from '../../platform/hub/transport.ts'
import type { CommunityFailure, CommunityResult } from '../community/hub-r7-response.ts'
import type { HubTopicSearchQuery } from './hub-topic-client.ts'
import type { HubTopicSearchResult } from './hub-topic-contract.ts'

export type TopicSearchState
  = | { status: 'idle' | 'loading', query?: string | undefined }
    | { status: 'ready', result: HubTopicSearchResult, query?: string | undefined }
    | { status: 'error', code: CommunityFailure['code'], query?: string | undefined }

export function createTopicSearch(
  read: (input: HubTopicSearchQuery) => HubTask<CommunityResult<HubTopicSearchResult>>,
  onChange: (state: TopicSearchState) => void,
) {
  let pending: HubTask<CommunityResult<HubTopicSearchResult>> | undefined
  let lastQuery: string | undefined

  async function search(query?: string) {
    lastQuery = query
    pending?.cancel()
    const task = read(query === undefined ? {} : { query })
    pending = task
    // 带上 query：视图据此判断「这次 loading 是否属于当前输入」。
    // 丢掉它会让输入中的视图误以为自己在等一份旧查询的结果。
    onChange({ status: 'loading', query })
    const result = await task.result
    if (task !== pending) {
      return
    }
    pending = undefined
    onChange(result.ok ? { status: 'ready', result: result.value, query } : { status: 'error', code: result.error.code, query })
  }

  function clear() {
    pending?.cancel()
    pending = undefined
    lastQuery = undefined
    onChange({ status: 'idle' })
  }

  return { search, clear, retry: () => search(lastQuery) }
}
