import type { HubTask } from '../../platform/hub/transport.ts'
import type { CommunityFailure, CommunityResult } from '../community/hub-r7-response.ts'
import type { HubTopicSearchQuery } from './hub-topic-client.ts'
import type { HubTopicSearchResult } from './hub-topic-contract.ts'

export type TopicSearchState
  = | { status: 'idle' | 'loading' }
    | { status: 'ready', result: HubTopicSearchResult }
    | { status: 'error', code: CommunityFailure['code'] }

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
    onChange({ status: 'loading' })
    const result = await task.result
    if (task !== pending) {
      return
    }
    pending = undefined
    onChange(result.ok ? { status: 'ready', result: result.value } : { status: 'error', code: result.error.code })
  }

  function clear() {
    pending?.cancel()
    pending = undefined
    lastQuery = undefined
    onChange({ status: 'idle' })
  }

  return { search, clear, retry: () => search(lastQuery) }
}
