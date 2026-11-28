import type { TopicReadDependencies } from '../../../modules/community-topics/index.ts'
import type { CommunityCloudbaseCollections, CommunityCloudbaseDatabase } from './community-store.ts'
import type { TopicCloudbaseCollections, TopicCloudbaseDatabase } from './topic-store.ts'
import { createCommunityTopicService } from '../../../modules/community-topics/index.ts'
import { cloudbaseCommunityTransaction } from './community-store.ts'
import { cloudbaseTopicTransaction, createCloudbaseTopicStore } from './topic-store.ts'

interface CloudbaseTopicOptions extends Omit<TopicReadDependencies, 'store' | 'now'> {
  getDatabase: () => TopicCloudbaseDatabase & CommunityCloudbaseDatabase
  now?: () => number
}

export function createCloudbaseTopicService({ getDatabase, now = Date.now, cursorSigningKey }: CloudbaseTopicOptions) {
  return createCommunityTopicService({ store: createCloudbaseTopicStore(getDatabase), now, cursorSigningKey })
}

export function cloudbaseCommunityTopicTransactions(transaction: CommunityCloudbaseCollections & TopicCloudbaseCollections) {
  return { community: cloudbaseCommunityTransaction(transaction), topics: cloudbaseTopicTransaction(transaction) }
}
