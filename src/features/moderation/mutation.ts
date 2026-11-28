import type { CloudMutationV1 } from '../../../shared/cloud/index.ts'

let sequence = 0

export function createModerationMutation(): CloudMutationV1 {
  const startedAtMs = Date.now()
  const entropy = Math.random().toString(36).slice(2)
  return { requestId: `mod-${startedAtMs.toString(36)}-${++sequence}-${entropy}`, startedAtMs }
}
