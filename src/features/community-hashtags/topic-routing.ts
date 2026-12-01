import { pathSegment } from '../community/hub-r7-contract.ts'

export function topicIdFromRoute(options?: { topicId?: unknown }): string | undefined {
  const id = options?.topicId
  return typeof id === 'string' && pathSegment(id) ? id : undefined
}

export function topicPageTarget(topicId: string) {
  return { path: 'pages/community/topic', query: { topicId } } as const
}

export function topicComposeTarget(topicId: string) {
  return { path: 'pages/community/compose', query: { topicId } } as const
}
