import type { ExistingTopicSelection } from './draft-topics.ts'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'
import { openPage } from '../../platform/wechat/navigation.ts'
import { createCommunityTopicClient } from './public-client.ts'
import { createTopicComposePrefill, topicComposeTarget, topicPageTarget } from './topic-routing.ts'

const client = createCommunityTopicClient(cloudRuntime.call)
const prefill = createTopicComposePrefill(client.topicPosts)

export const searchCommunityTopics = client.topicSearch
export const readCommunityTopicPosts = client.topicPosts
export const resolveTopicComposePrefill = prefill.resolve

export function openCommunityTopic(topicId: string): Promise<void> {
  return openPage(topicPageTarget(topicId))
}

export async function openTopicCompose(topic: ExistingTopicSelection): Promise<void> {
  const clear = prefill.offer(topic)
  try {
    await openPage(topicComposeTarget(topic.topicId))
  }
  catch (error) {
    clear()
    throw error
  }
}
