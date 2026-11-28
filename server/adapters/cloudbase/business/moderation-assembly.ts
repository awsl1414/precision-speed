import type { ModerationDependencies, ModerationTransaction } from '../../../modules/moderation/index.ts'
import type {
  ModerationCloudbaseDatabase,
  ModerationCloudbaseTransaction,
  ModerationCloudbaseTransactionRunner,
  StageRelatedModerationEffects,
} from './moderation-store.ts'
import { createHmac } from 'node:crypto'
import { createModerationService } from '../../../modules/moderation/index.ts'
import { cloudbaseModerationTransaction, createCloudbaseModerationStore } from './moderation-store.ts'

interface CloudbaseModerationOptions<Collections extends ModerationCloudbaseTransaction>
  extends Pick<ModerationDependencies, 'identity' | 'now' | 'cursorSigningKey' | 'readEvidenceImageIds'> {
  scope: { appId: string, environmentId: string }
  getDatabase: () => ModerationCloudbaseDatabase
  runTransaction: ModerationCloudbaseTransactionRunner<Collections>
  stageRelatedEffects?: StageRelatedModerationEffects<Collections>
  withTransaction?: <T>(raw: Collections, work: (transaction: ModerationTransaction) => Promise<T>) => Promise<T>
}

export function createCloudbaseModerationService<Collections extends ModerationCloudbaseTransaction>({
  scope,
  getDatabase,
  runTransaction,
  identity,
  now,
  cursorSigningKey,
  stageRelatedEffects,
  withTransaction = (raw, work) => work(cloudbaseModerationTransaction(raw, stageRelatedEffects)),
  readEvidenceImageIds,
}: CloudbaseModerationOptions<Collections>) {
  if (cursorSigningKey.byteLength < 32) {
    throw new Error('举报游标签名密钥至少需要 32 字节')
  }
  const scopedKey = createHmac('sha256', cursorSigningKey)
    .update(JSON.stringify(['precision.moderation.cursor.v1', scope.appId, scope.environmentId]))
    .digest()
  return createModerationService({
    identity,
    now,
    cursorSigningKey: scopedKey,
    store: createCloudbaseModerationStore(getDatabase),
    runTransaction: work => runTransaction(raw => withTransaction(raw, work)),
    readEvidenceImageIds,
  })
}
