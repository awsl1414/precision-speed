import type { TopicApproval } from '../../../modules/community-topics/index.ts'
import type { PostRecord } from '../../../modules/community/contracts.ts'
import { validateTopicName } from '../../../../shared/community/topic-name.ts'
import { isMediaImageIdList } from '../../../modules/community-media/index.ts'
import { topicIdFor } from '../../../modules/community-topics/index.ts'
import { digest, id, integer, record } from './media-records.ts'

export function readTopicApproval(value: unknown): TopicApproval {
  const { post, topics } = record(value)
  const identity = record(post)
  const postVersion = { postId: id(identity.postId), ownerId: id(identity.ownerId), revision: integer(identity.revision, 1) }
  if (!Array.isArray(topics) || topics.length > 5) {
    throw new Error('配图帖子话题审核证据无效')
  }
  const ids = new Set<string>()
  return {
    post: postVersion,
    topics: topics.map((value) => {
      const { topicId, name, normalizedName, reviewedNewName } = record(value)
      const validated = validateTopicName(name)
      if (!validated.ok || validated.displayName !== name || validated.normalizedName !== normalizedName
        || topicId !== topicIdFor(validated.normalizedName) || ids.has(topicId) || typeof reviewedNewName !== 'boolean') {
        throw new Error('配图帖子话题审核证据无效')
      }
      ids.add(topicId)
      return { topicId, name, normalizedName, reviewedNewName }
    }),
  }
}

export function readReviewPublication(value: unknown): NonNullable<PostRecord['reviewPublication']> {
  const { revision, images, attachment } = record(value)
  if (!Array.isArray(images) || typeof attachment !== 'boolean'
    || !isMediaImageIdList(images.map(image => record(image).imageId))
    || (images.length === 0 && !attachment)) {
    throw new Error('配图帖子公开证据无效')
  }
  return {
    revision: integer(revision, 1),
    images: images.map((value) => {
      const image = record(value)
      return { imageId: id(image.imageId), contentDigest: digest(image.contentDigest) }
    }),
    attachment,
  }
}
