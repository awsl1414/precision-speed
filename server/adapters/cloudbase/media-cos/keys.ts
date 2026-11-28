import type { MediaObjectKind } from '../../../modules/community-media/model.ts'
import { isMediaObjectKey } from '../../../modules/community-media/model.ts'
import { unavailable } from './client.ts'

export const mediaPrefixes = {
  staging: 'community-media/staging/',
  sealed: 'community-media/sealed/',
  derived: 'community-media/derived/',
} satisfies Record<MediaObjectKind, string>

export function requireKey(key: string, ...kinds: MediaObjectKind[]) {
  if (typeof key !== 'string' || !isMediaObjectKey(key) || !kinds.some(kind => key.startsWith(mediaPrefixes[kind]))) {
    return unavailable()
  }
}
