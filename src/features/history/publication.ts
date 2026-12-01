import type { RankingPublication } from '../ranking/publication.ts'
import type { createLocalSpeedHistory, SpeedHistoryRecord, SpeedHistoryStorage } from './index.ts'
import { createSpeedHistory } from './index.ts'

export function createHistoryPublication(storage: SpeedHistoryStorage, publication: RankingPublication, local?: ReturnType<typeof createLocalSpeedHistory>) {
  const history = createSpeedHistory(storage, {
    read: publication.read,
    async withDeletionStatus(record, apply) {
      try {
        const outcome = await publication.withCheckedStatus(record, apply)
        return typeof outcome === 'string' ? outcome : 'busy'
      }
      catch {
        return 'publication-read-failed'
      }
    },
  }, local)

  function createDeleteConfirmation(record: SpeedHistoryRecord) {
    const confirmation = publication.createConfirmation(record, 'delete-published-history')

    async function confirmDelete() {
      const result = await confirmation.confirm()
      const deletion = result.status === 'complete' ? await history.deleteRecord(record.id, 'local') : undefined
      return { result, deletion }
    }

    return { ...confirmation, confirmDelete }
  }

  function createDeleteCheck(record: SpeedHistoryRecord) {
    return publication.createConfirmation(record, 'delete-published-history', { checkOnly: true })
  }

  return { history, createDeleteConfirmation, createDeleteCheck }
}
