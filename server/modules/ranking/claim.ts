import type { RankingResult, RankingScope } from './model.ts'
import type { ScoreClaim, ScoreClaimTransaction } from './ports.ts'
import type { ValidatedScoreReport } from './score.ts'
import { failure } from './model.ts'
import { scoreKeyFor, scoreReportDigest } from './score.ts'

export async function prepareScoreClaim(
  transaction: Pick<ScoreClaimTransaction, 'getScoreClaim'>,
  scope: RankingScope,
  validated: ValidatedScoreReport,
  ownerId: string,
  acceptedAtMs: number,
): Promise<RankingResult<{ scoreKey: string, newClaim: ScoreClaim | null }>> {
  const { report } = validated
  const scoreKey = scoreKeyFor(scope, report.roundId)
  const reportDigest = scoreReportDigest(report)
  const existing = await transaction.getScoreClaim(scoreKey)
  if (existing && (existing.ownerId !== ownerId || existing.reportDigest !== reportDigest)) {
    return failure('INVALID_SCORE', 'scoreReport', 'round_conflict')
  }
  const newClaim = existing ? null : { scoreKey, ownerId, reportDigest, acceptedAtMs }
  return { ok: true, data: { scoreKey, newClaim } }
}
