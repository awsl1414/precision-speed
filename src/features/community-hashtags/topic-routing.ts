import { pathSegment } from '../community/hub-r7-contract.ts'

export function topicIdFromRoute(options?: { topicId?: unknown }): string | undefined {
  const id = options?.topicId
  return typeof id === 'string' && pathSegment(id) ? id : undefined
}

export function topicPageTarget(topicId: string) {
  return { path: 'community/pages/topic', query: { topicId } } as const
}

export function topicComposeTarget(topicId: string) {
  return { path: 'community/pages/compose', query: { topicId } } as const
}
