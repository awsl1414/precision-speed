import type { createCommunityMedia, MediaTransaction } from '../../../modules/community-media/index.ts'
import type { CommunityTransaction } from '../../../modules/community/index.ts'
import type { MediaCloudbaseCollections } from './media-database.ts'
import type { CloudbaseMediaScope } from './media-records.ts'
import type { ModerationCloudbaseTransaction, StageRelatedModerationEffects } from './moderation-store.ts'
import { isMediaImageIdList } from '../../../modules/community-media/index.ts'
import { cloudbaseMediaTransaction } from './media-store.ts'
import { cloudbaseCommunityTransactionWithModeration, cloudbaseModerationTransaction } from './moderation-store.ts'

type PostWriter = Pick<CommunityTransaction, 'putPost'>
type MediaRemoval = Pick<ReturnType<typeof createCommunityMedia>, 'removePostImages'>

function withMediaRemoval<Transaction extends PostWriter>(
  transaction: Transaction,
  media: MediaTransaction,
  { removePostImages }: MediaRemoval,
): Transaction {
  return {
    ...transaction,
    async putPost(post) {
      if ((post.state === 'deleted' || post.state === 'takenDown') && isMediaImageIdList(post.imageIds, 1)) {
        const previous = await media.getPost(post.postId)
        if (previous?.imageIds.length && previous.state !== 'deleted' && previous.state !== 'takenDown') {
          await removePostImages(media, { postId: post.postId, revision: post.revision - 1 })
        }
      }
      await transaction.putPost(post)
    },
  }
}

export function cloudbaseCommunityMediaTransactions<Collections extends ModerationCloudbaseTransaction & MediaCloudbaseCollections>(
  transaction: Collections,
  scope: CloudbaseMediaScope,
  removal: MediaRemoval,
  stageRelatedEffects?: StageRelatedModerationEffects<Collections>,
) {
  const media = cloudbaseMediaTransaction(transaction, scope)
  return {
    media,
    community: withMediaRemoval(cloudbaseCommunityTransactionWithModeration(transaction), media, removal),
    moderation: withMediaRemoval(cloudbaseModerationTransaction(transaction, stageRelatedEffects), media, removal),
  }
}
