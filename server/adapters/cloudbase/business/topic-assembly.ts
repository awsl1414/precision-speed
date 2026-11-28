import type { TopicReadDependencies } from '../../../modules/community-topics/index.ts'
import type { CommunityDependencies } from '../../../modules/community/index.ts'
import type { CommunityCloudbaseCollections, CommunityCloudbaseDatabase } from './community-store.ts'
import type { TopicCloudbaseCollections, TopicCloudbaseDatabase } from './topic-store.ts'
import { createCommunityTopicService } from '../../../modules/community-topics/index.ts'
import { cloudbaseCommunityTransaction } from './community-store.ts'
import { cloudbaseTopicTransaction, createCloudbaseTopicStore } from './topic-store.ts'

interface CloudbaseTopicOptions extends Omit<TopicReadDependencies, 'store' | 'now'> {
  getDatabase: () => TopicCloudbaseDatabase & CommunityCloudbaseDatabase
  now?: () => number
  readPublishedContent?: CommunityDependencies['readPublishedContent']
}

export function createCloudbaseTopicService({ getDatabase, now = Date.now, cursorSigningKey, readPublishedContent }: CloudbaseTopicOptions) {
  return createCommunityTopicService({
    store: createCloudbaseTopicStore(getDatabase),
    async getPostImages(post) {
      const content = await readPublishedContent?.(post)
      return content === null ? null : content?.imageIds ?? []
    },
    now,
    cursorSigningKey,
  })
}

export function cloudbaseCommunityTopicTransactions(transaction: CommunityCloudbaseCollections & TopicCloudbaseCollections) {
  return { community: cloudbaseCommunityTransaction(transaction), topics: cloudbaseTopicTransaction(transaction) }
}
