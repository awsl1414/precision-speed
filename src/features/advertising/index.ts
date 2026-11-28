const placements = {
  speedTest: { after: 'speedTestContent' },
  ranking: { after: 'item', count: 3 },
  community: { after: 'item', count: 3 },
  topic: { after: 'item', count: 3 },
  publicPost: { after: 'item', count: 2 },
  history: { after: 'item', count: 5 },
  about: { after: 'faq' },
} as const

export type AdvertisingPage = keyof typeof placements
export type AdvertisingPlacement = typeof placements[AdvertisingPage]

export function getAdvertisingPlacement<Page extends AdvertisingPage>(page: Page): typeof placements[Page] {
  return placements[page]
}

export interface AdvertisingInput {
  readonly contentReady: boolean
  readonly validItemCount?: number
  readonly hasPendingImageRetry?: boolean
  readonly operationActive: boolean
  readonly speedTestActive: boolean
  readonly viewport: {
    readonly anchorTop: number
    readonly height: number
  } | null
}

export interface AdvertisingRequest {
  readonly id: number
}

export interface AdvertisingPlatformEvent {
  readonly type: 'loaded' | 'failed' | 'closed' | 'cancelled'
  readonly request: AdvertisingRequest
}

type MaterialState
  = | { status: 'idle' | 'failed' | 'closed' }
    | { status: 'loading' | 'ready', request: AdvertisingRequest }

export interface AdvertisingDecision {
  readonly status: MaterialState['status']
  readonly paused: boolean
  readonly canLoad: boolean
  readonly shouldShow: boolean
}

export interface AdvertisingSession {
  readonly placement: AdvertisingPlacement
  update: (input: AdvertisingInput) => AdvertisingDecision
  beginLoad: () => AdvertisingRequest | null
  handlePlatformEvent: (event: AdvertisingPlatformEvent) => AdvertisingDecision
}

function anchorRange(viewport: AdvertisingInput['viewport']): 'unknown' | 'near' | 'outside' {
  if (!viewport) {
    return 'unknown'
  }

  const { anchorTop, height } = viewport
  if (!(height > 0 && height < Infinity && anchorTop > -Infinity && anchorTop < Infinity)) {
    return 'unknown'
  }

  return anchorTop >= 0 && anchorTop <= 2 * height ? 'near' : 'outside'
}

export function createAdvertisingSession(page: AdvertisingPage): AdvertisingSession {
  const placement = getAdvertisingPlacement(page)
  let contentEligible = false
  let range: ReturnType<typeof anchorRange> = 'unknown'
  let displayed = false
  let material: MaterialState = { status: 'idle' }
  let requestId = 0

  function decide(): AdvertisingDecision {
    const paused = !contentEligible || material.status === 'failed' || material.status === 'closed'
    displayed = !paused && material.status === 'ready' && range !== 'unknown'
      && (displayed || range === 'near')

    return {
      status: material.status,
      paused,
      canLoad: !paused && material.status === 'idle' && range === 'near',
      shouldShow: displayed,
    }
  }

  return {
    placement,
    update(input) {
      contentEligible = input.contentReady && !input.operationActive && !input.speedTestActive
        && (page !== 'publicPost' || !input.hasPendingImageRetry)
        && (placement.after !== 'item' || (input.validItemCount ?? 0) >= placement.count)
      range = anchorRange(input.viewport)
      return decide()
    },
    beginLoad() {
      if (!decide().canLoad) {
        return null
      }

      const request = { id: ++requestId }
      material = { status: 'loading', request }
      return request
    },
    handlePlatformEvent({ type, request }) {
      if (!('request' in material) || material.request !== request) {
        return decide()
      }

      switch (type) {
        case 'loaded':
          material = { status: 'ready', request }
          break
        case 'failed':
          material = { status: 'failed' }
          break
        case 'closed':
          if (material.status === 'ready') {
            material = { status: 'closed' }
          }
          break
        case 'cancelled':
          if (material.status === 'loading') {
            material = { status: 'idle' }
          }
          break
      }

      return decide()
    },
  }
}
