import type { HubTask } from '../../platform/hub/transport.ts'
import type { CommunityResult } from '../community/hub-r7-response.ts'
import type { DraftTopicSelection, HubDraftTopicSource } from './draft-topics.ts'
import type { HubTopicOptions, HubTopicPostsQuery, HubTopicReadTask, HubTopicSearchQuery } from './hub-topic-client.ts'
import type { HubTopicSearchResult } from './hub-topic-contract.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'
import { appBase } from '../../platform/hub/transport.ts'
import { openPage } from '../../platform/wechat/navigation.ts'
import { postSummary } from '../community/hub-r7-contract.ts'
import { fail } from '../community/hub-r7-response.ts'
import { delivered } from '../community/hub-r7-session-utils.ts'
import { createHubTopicClient } from './hub-topic-client.ts'
import { topicComposeTarget, topicIdFromRoute, topicPageTarget } from './topic-routing.ts'

type TopicBinding = Omit<HubTopicOptions, 'postSummary'> & {
  readonly canPrefillCompose?: () => boolean
}

export type { TopicBinding }

function createBinding(options: TopicBinding) {
  const base = appBase(options.origin, options.app)
  if (!base || !options.environment || options.environment.trim() !== options.environment) {
    return undefined
  }
  return {
    client: createHubTopicClient({ ...options, postSummary }),
    source: Object.freeze({ appBase: base, environment: options.environment }) satisfies HubDraftTopicSource,
    canPrefillCompose: options.canPrefillCompose,
    results: new WeakMap<HubTopicSearchResult, { query?: string }>(),
  }
}

let active: ReturnType<typeof createBinding>
let unsubscribeSession: (() => void) | undefined
const bindingListeners = new Set<() => void>()
const sessionListeners = new Set<() => void>()

function notify(listeners: Set<() => void>) {
  for (const listener of [...listeners]) {
    try {
      listener()
    }
    catch {
      // 单个视图异常不能阻止其他视图清除旧部署的数据。
    }
  }
}

function subscribe(listeners: Set<() => void>, listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function replaceBinding(next: typeof active) {
  const previous = active
  unsubscribeSession?.()
  active = next
  unsubscribeSession = next?.client.onSessionChange(() => notify(sessionListeners))
  previous?.client.dispose()
  notify(sessionListeners)
  notify(bindingListeners)
}

// 微信发行业务未获准注册端口。仅受信组合层可调用，不从页面参数、环境变量或旧配置建端口。
export function bindCommunityTopics(options: TopicBinding) {
  const next = createBinding(options)
  replaceBinding(next)
  return () => {
    if (next && active === next) {
      replaceBinding(undefined)
    }
  }
}

export function onTopicBindingChange(listener: () => void) {
  return subscribe(bindingListeners, listener)
}

export function searchCommunityTopics(input: HubTopicSearchQuery = {}): HubTask<CommunityResult<HubTopicSearchResult>> {
  const binding = active
  if (!binding) {
    return delivered(fail('UNAVAILABLE'))
  }
  const task = binding.client.searchTopics(input)
  const { query } = input
  return {
    cancel: task.cancel,
    result: task.result.then((result) => {
      if (binding !== active) {
        return fail('CANCELLED')
      }
      if (result.ok) {
        binding.results.set(result.value, query === undefined ? {} : { query })
      }
      return result
    }),
  }
}

export function selectCommunityTopic(result: HubTopicSearchResult, topicId?: string): DraftTopicSelection | undefined {
  const binding = active
  const search = binding?.results.get(result)
  if (!binding || !search) {
    return undefined
  }
  if (topicId !== undefined) {
    const topic = result.items.find(item => item.topicId === topicId)
    return topic && { topicId: topic.topicId, name: topic.name, hubTopicSource: binding.source }
  }
  const name = validateTopicName(search.query)
  if (name.ok && !result.exactTopicId) {
    return { name: name.displayName, hubTopicSource: binding.source }
  }
}

/**
 * 用当前输入直接生成新话题候选，不等搜索回包。
 * 「是否已有同名话题」由搜索结果的 `exactTopicId` 单独判断，而不是这里；
 * 调用方据此决定显示「创建」还是「使用已有话题」。仍然要求已绑定 Hub 部署：
 * 来源标记是投稿去重与部署隔离的依据，不能凭空造一个。
 */
export function createCommunityTopic(name: string): DraftTopicSelection | undefined {
  const binding = active
  const validated = validateTopicName(name)
  if (!binding || !validated.ok) {
    return undefined
  }
  return { name: validated.displayName, hubTopicSource: binding.source }
}

export const communityTopicFeed = {
  read(topicId: string, query: HubTopicPostsQuery): HubTopicReadTask {
    const binding = active
    if (!binding) {
      return delivered(fail('UNAVAILABLE'))
    }
    const task = binding.client.topicPosts(topicId, query)
    return {
      ...task,
      result: task.result.then(result => binding === active ? result : fail('CANCELLED')),
    }
  },
  onSessionChange: (listener: () => void) => subscribe(sessionListeners, listener),
}

export function openCommunityTopic(topicId: string): Promise<void> {
  return openPage(topicPageTarget(topicId))
}

// 这里只表达“当前会话无法安全沿用预填”，不是话题投稿的产品开关。
export const topicComposeUnavailable = '暂时无法打开发帖页。'

function canPrefill(binding: typeof active) {
  return binding && binding === active && binding.canPrefillCompose?.() === true
}

export async function openTopicCompose(topicId: string): Promise<void> {
  const binding = active
  const scope = binding?.client.current()
  if (!binding || !scope || !canPrefill(binding) || !binding.client.isCurrent(scope)) {
    throw new Error(topicComposeUnavailable)
  }
  await openPage(topicComposeTarget(topicId))
}

export async function resolveTopicComposePrefill(options?: { topicId?: unknown }) {
  const topicId = topicIdFromRoute(options)
  if (!topicId) {
    return undefined
  }
  const binding = active
  const scope = binding?.client.current()
  if (!binding || !scope || !canPrefill(binding) || !binding.client.isCurrent(scope)) {
    throw new Error(topicComposeUnavailable)
  }
  let task: ReturnType<typeof binding.client.topicPosts> | undefined
  let changed = false
  const unsubscribe = communityTopicFeed.onSessionChange(() => {
    changed = true
    task?.cancel()
  })
  try {
    task = binding.client.topicPosts(topicId, { limit: 1 })
    const result = await task.result
    if (!result.ok || changed || !canPrefill(binding) || !binding.client.isCurrent(scope) || binding !== active) {
      throw new Error(topicComposeUnavailable)
    }
    const { topic } = result.value
    return { topicId: topic.topicId, name: topic.name, hubTopicSource: binding.source }
  }
  finally {
    unsubscribe()
  }
}
