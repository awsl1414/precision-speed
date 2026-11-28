import type { TopicSearchInput, TopicSearchResult } from './public-client.ts'

export type TopicSearchState
  = | { status: 'idle' | 'loading' }
    | { status: 'ready', result: TopicSearchResult }
    | { status: 'error', error: unknown }

export function createTopicSearch(
  read: (input: TopicSearchInput) => Promise<TopicSearchResult>,
  onChange: (state: TopicSearchState) => void,
) {
  let revision = 0
  let lastQuery: string | undefined

  async function search(query?: string) {
    lastQuery = query
    const request = ++revision
    onChange({ status: 'loading' })
    try {
      const result = await read({ query })
      if (request === revision) {
        onChange({ status: 'ready', result })
      }
    }
    catch (error) {
      if (request === revision) {
        onChange({ status: 'error', error })
      }
    }
  }

  function clear() {
    revision++
    lastQuery = undefined
    onChange({ status: 'idle' })
  }

  return { search, clear, retry: () => search(lastQuery) }
}
