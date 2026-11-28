import type { TopicLink, TopicRecord } from '../../server/modules/community-topics/index.ts'
import type { PostRecord } from '../../server/modules/community/contracts.ts'
import assert from 'node:assert/strict'
import { topicIdFor, topicLinkIdFor } from '../../server/modules/community-topics/index.ts'
import { validateTopicName } from '../../shared/community/topic-name.ts'
import { topicDatabase } from './database.ts'

export const nowMs = 10_000
export const actor = { userId: 'author', nickname: '作者' }
export const context = { appId: 'app', environmentId: 'test', openId: 'trusted' }

export function topicRecord(input: string, publicPostCount = 1): TopicRecord {
  const result = validateTopicName(input)
  assert.ok(result.ok)
  const { displayName: name, normalizedName } = result
  return { topicId: topicIdFor(normalizedName), name, normalizedName, publicPostCount, discoverable: publicPostCount > 0 }
}

export function postRecord(postId: string, fields: Partial<PostRecord> = {}): PostRecord & { publishedAtMs: number, state: 'published' } {
  return {
    ...fields,
    postId,
    state: 'published',
    publishedAtMs: fields.publishedAtMs ?? nowMs,
    ownerId: fields.ownerId ?? actor.userId,
    nickname: actor.nickname,
    category: 'networkExperience',
    title: '网络体验',
    body: '正文',
    submittedAtMs: nowMs - 10,
    revision: fields.revision ?? 1,
    replyCount: 2,
  }
}

export function topicFixture() {
  const fixture = topicDatabase()
  return {
    ...fixture,
    seedTopic({ topicId, ...topic }: TopicRecord) {
      fixture.seed('topics', topicId, topic)
    },
    seedLink(link: TopicLink) {
      fixture.seed('topic_links', topicLinkIdFor(link.topicId, link.postId), { ...link })
    },
    seedPost({ postId, ...post }: PostRecord) {
      fixture.seed('posts', postId, post)
    },
  }
}
