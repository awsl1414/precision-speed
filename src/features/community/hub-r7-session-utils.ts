import type { HubTask } from '../../platform/hub/transport.ts'
import type { CommunitySession } from './hub-r7-session.ts'
import { record } from './hub-r7-contract.ts'

export function delivered<T>(value: T): HubTask<T> {
  return { result: Promise.resolve(value), cancel: () => {} }
}
export function freezeJson<T>(value: T): T {
  if (Array.isArray(value)) {
    value.forEach(freezeJson)
  }
  else if (record(value)) {
    Object.values(value).forEach(freezeJson)
  }
  return Object.freeze(value)
}

export function sameSession(a: CommunitySession, b: CommunitySession) {
  return a.generation === b.generation && a.kind === b.kind
    && (a.kind !== 'member' || (b.kind === 'member' && a.userId === b.userId))
}
