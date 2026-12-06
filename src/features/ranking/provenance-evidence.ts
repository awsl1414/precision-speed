import type { SpeedHistoryRecord } from '../history/index.ts'
import type { ComparisonEvidence } from './anonymous-comparison.ts'
import { readResultProvenance } from '../history/index.ts'

/**
 * 从本机记录上的持久溯源取出比较资格。
 *
 * 这是纯同步读取：不发请求、不读页面状态，也不从本机展示精度的 Mbps 反推原始 bps。
 * 作用域、保留截止与完成时刻任一不符即视为没有资格——旧绑定不能借给别的账号，
 * 也不能用同节点同口径的其他成绩顶替。
 */
export function readProvenanceEvidence(
  record: Readonly<SpeedHistoryRecord>,
  scope: string,
  now: number,
): ComparisonEvidence | undefined {
  const remote = readResultProvenance(record)
  if (!remote || remote.scope !== scope) {
    return
  }
  if (remote.retainedUntilMs <= now) {
    return
  }
  if (remote.summary.completedAtMs !== record.completedAt) {
    return
  }
  return {
    summary: { ...remote.summary },
    attribution: { status: 'saved', comparisonKey: remote.comparisonKey, retainedUntilMs: remote.retainedUntilMs },
  }
}
