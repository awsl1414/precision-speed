import type { RankingScope, RankingServiceOptions } from '../../../modules/ranking/index.ts'
import type { RankingReleaseRegistration } from './ranking-release.ts'
import type { RankingCloudbaseDatabase, RankingCloudbaseTransactionRunner } from './ranking-store.ts'
import { Buffer } from 'node:buffer'
import { createHmac, createSecretKey } from 'node:crypto'
import { createRankingService } from '../../../modules/ranking/index.ts'
import { selectRankingRelease } from './ranking-release.ts'
import { createCloudbaseRankingStore, reserveRankingQuota } from './ranking-store.ts'

interface CloudbaseRankingOptions {
  scope: RankingScope
  getDatabase: () => RankingCloudbaseDatabase
  runTransaction: RankingCloudbaseTransactionRunner
  identity: RankingServiceOptions['identity']
  identityHashKey: Uint8Array
  environment: NodeJS.ProcessEnv
  releases?: readonly RankingReleaseRegistration[]
  now?: () => number
}

function positiveInteger(environment: NodeJS.ProcessEnv, key: string, max: number): number {
  const value = environment[key]
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max || String(parsed) !== value) {
    throw new Error(`${key} 需要 1 到 ${max} 之间的整数`)
  }
  return parsed
}

export function rateLimit(environment: NodeJS.ProcessEnv, prefix: string) {
  return {
    max: positiveInteger(environment, `${prefix}_LIMIT`, Number.MAX_SAFE_INTEGER),
    windowMs: positiveInteger(environment, `${prefix}_WINDOW_SECONDS`, 86_400) * 1000,
  }
}

export function createCloudbaseRankingService({
  scope,
  getDatabase,
  runTransaction,
  identity,
  identityHashKey,
  environment,
  releases,
  now,
}: CloudbaseRankingOptions) {
  const { catalog } = selectRankingRelease(environment.SCORE_CATALOG_REVISION ?? '', releases)
  const encoded = environment.CURSOR_SIGNING_KEY ?? ''
  const cursorSigningKey = Buffer.from(encoded, 'base64url')
  if (cursorSigningKey.length !== 32 || cursorSigningKey.toString('base64url') !== encoded || !cursorSigningKey.some(byte => byte !== 0)) {
    throw new Error('CURSOR_SIGNING_KEY 需要 32 个随机字节的无填充 base64url 编码')
  }
  if (identityHashKey.byteLength < 32) {
    throw new Error('排行限频需要身份摘要密钥')
  }
  const comparisonKey = createSecretKey(identityHashKey)
  const publicationLimit = rateLimit(environment, 'RANKING_PUBLICATION')
  const comparisonLimit = rateLimit(environment, 'RANKING_COMPARISON')
  const maxSamples = positiveInteger(environment, 'RANKING_MAX_SAMPLES', 2_147_483_646)
  const store = createCloudbaseRankingStore({ getDatabase, runTransaction, scope, publicationLimit, maxSamples })
  return createRankingService({
    scope,
    catalog,
    store,
    identity,
    cursorSigningKey,
    now,
    async allowComparison(context, asOfMs) {
      const actorKey = createHmac('sha256', comparisonKey)
        .update(JSON.stringify(['precision.ranking.comparison.actor.v1', context.openId]))
        .digest('hex')
      return runTransaction(transaction => reserveRankingQuota(transaction, scope, 'comparison', actorKey, asOfMs, comparisonLimit))
    },
  })
}
