import type { TopicReference } from '../../../shared/cloud/topics.ts'
import type { PostRecord } from '../community/contracts.ts'
import type { PublishedTopicPost, TopicTransaction } from './ports.ts'
import type { TopicApproval } from './submission.ts'
import { CommunityError } from '../community/contracts.ts'
import { publicTopic, publicTopicReferences, topicReference } from './model.ts'
import { resolveTopicApproval } from './submission.ts'

function publicTopicIds(post: PostRecord): string[] {
  return post.state === 'published' ? [...new Set(publicTopicReferences(post).map(topic => topic.topicId))] : []
}

async function removeLink(tx: TopicTransaction, topicId: string, postId: string): Promise<void> {
  if (!await tx.getTopicLink(topicId, postId)) {
    return
  }
  const stored = await tx.getTopic(topicId)
  if (!stored || !stored.discoverable) {
    throw new CommunityError('UNAVAILABLE')
  }
  const publicPostCount = publicTopic(stored).publicPostCount - 1
  await tx.deleteTopicLink(topicId, postId)
  await tx.putTopic({ ...stored, publicPostCount, discoverable: publicPostCount > 0 })
}

async function reconcile(
  tx: TopicTransaction,
  previousIds: readonly string[],
  post: PublishedTopicPost,
  approval: TopicApproval,
): Promise<TopicReference[]> {
  const { postId, publishedAtMs } = post
  if (post.state !== 'published' || !Number.isSafeInteger(publishedAtMs) || publishedAtMs < 0) {
    throw new CommunityError('CONFLICT')
  }
  const topics = await resolveTopicApproval(tx, post, approval)
  const nextIds = new Set(topics.map(topic => topic.topicId))
  for (const topicId of previousIds) {
    if (!nextIds.has(topicId)) {
      await removeLink(tx, topicId, postId)
    }
  }
  for (const topic of topics) {
    const { topicId } = topic
    const link = await tx.getTopicLink(topicId, postId)
    if (!link) {
      await tx.putTopic({ ...topic, publicPostCount: topic.publicPostCount + 1, discoverable: true })
    }
    else if (!topic.discoverable) {
      throw new CommunityError('UNAVAILABLE')
    }
    if (link?.publishedAtMs !== publishedAtMs) {
      await tx.putTopicLink({ topicId, postId, publishedAtMs })
    }
  }
  return topics.map(topicReference)
}

export function attachPublicTopics(tx: TopicTransaction, post: PublishedTopicPost, approval: TopicApproval): Promise<TopicReference[]> {
  return reconcile(tx, [], post, approval)
}

export function replacePublicTopics(
  tx: TopicTransaction,
  previous: PostRecord,
  post: PublishedTopicPost,
  approval: TopicApproval,
): Promise<TopicReference[]> {
  if (previous.state !== 'published' || previous.postId !== post.postId || previous.ownerId !== post.ownerId) {
    throw new CommunityError('CONFLICT')
  }
  return reconcile(tx, publicTopicIds(previous), post, approval)
}

export async function removePublicTopics(tx: TopicTransaction, previous: PostRecord): Promise<void> {
  for (const topicId of publicTopicIds(previous)) {
    await removeLink(tx, topicId, previous.postId)
  }
}
