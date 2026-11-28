import type { Buffer } from 'node:buffer'
import type { ImageReviewProcessor } from '../../../modules/community-media-review/index.ts'
import type { CosDerivationStorage } from '../media-cos/index.ts'
import type { processCommunityImage } from '../media-processing/index.ts'
import { fork } from 'node:child_process'

type Variants = Awaited<ReturnType<typeof processCommunityImage>>
type ImageIssue = 'invalid' | 'unsupported' | 'unavailable'
type ProcessingResult = { readonly outcome: 'sanitized', readonly variants: Variants } | { readonly outcome: ImageIssue }
type Derivation = Pick<ImageReviewProcessor, 'beginDerivation' | 'commitDerivation'>

const unavailable = { outcome: 'unavailable' } as const
const localEntry = './runtime/sanitize.mts'

function sanitize(entry: URL, bytes: Buffer, remainingMs: number): Promise<ProcessingResult> {
  return new Promise((resolve) => {
    // libvips 的秒级超时不能停止所有原生阶段，子进程退出后才释放并发名额。
    const child = fork(entry, [], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      env: {},
      signal: AbortSignal.timeout(remainingMs),
      killSignal: 'SIGKILL',
    })
    let result: ProcessingResult = unavailable
    child.once('message', (message: ProcessingResult) => {
      result = message
    })
    child.once('error', () => {
      result = unavailable
    })
    child.once('close', code => resolve(code === 0 ? result : unavailable))
    child.send(bytes, (error) => {
      if (error) {
        child.kill('SIGKILL')
      }
    })
  })
}

export function createMaintenanceProcessor(
  media: Derivation,
  storage: CosDerivationStorage,
  now = Date.now,
  entry = new URL(localEntry, import.meta.url),
): ImageReviewProcessor {
  return {
    beginDerivation: media.beginDerivation,
    commitDerivation: media.commitDerivation,
    async process(lease) {
      try {
        const bytes = await storage.readSealedImage(lease)
        const remainingMs = Math.min(lease.writeUntilMs - now(), 20_000)
        if (remainingMs <= 0) {
          return unavailable
        }
        const result = await sanitize(entry, bytes, remainingMs)
        if (now() >= lease.writeUntilMs) {
          return unavailable
        }
        if (result.outcome !== 'sanitized') {
          return result
        }
        const variants = await storage.writeSanitizedImages(lease, result.variants)
        return now() < lease.writeUntilMs ? { outcome: 'sanitized', variants } : unavailable
      }
      catch {
        return unavailable
      }
    },
  }
}
