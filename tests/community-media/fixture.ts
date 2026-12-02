import type {
  CommunityImageInspection,
  CommunityImageLease,
  CommunityMediaContext,
  CommunityMediaPick,
  CommunityMediaStorage,
} from '../../src/features/community-media/index.ts'
import type { IdentityCredential } from '../../src/features/identity/contracts.ts'
import { createCommunityMediaDraft } from '../../src/features/community-media/index.ts'

type ReserveArgs = Parameters<CommunityMediaStorage['reserve']>
type UploadArgs = Parameters<CommunityMediaStorage['upload']>
type CompleteData = Awaited<ReturnType<CommunityMediaStorage['complete']>['promise']>

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

export function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

function request<T, Args extends unknown[]>(...args: Args) {
  const task = {
    ...deferred<T>(),
    args,
    aborts: 0,
    abort: () => { task.aborts++ },
  }
  return task
}

export function readable(
  format: Extract<CommunityImageInspection, { status: 'readable' }>['format'] = 'jpeg',
  sizeBytes = 200_000,
  animated = false,
): CommunityImageInspection {
  return { status: 'readable', format, sizeBytes, animated }
}

export function slot(localImageId: string, expiresAtMs = 1_000): Extract<CommunityImageLease, { uploaded: false }> {
  return {
    localImageId,
    imageId: `asset-${localImageId}`,
    expiresAtMs,
    uploaded: false,
    uploadUrl: 'fake-upload-target',
    formFields: { key: `fake-staging-${localImageId}` },
  }
}

export function ready(imageId: string, expiresAtMs = 1_000): CompleteData {
  return { imageId, state: 'ready', expiresAtMs }
}

export function setup() {
  const reserveRequests: ReturnType<typeof request<CommunityImageLease, ReserveArgs>>[] = []
  const transfers: ReturnType<typeof request<void, UploadArgs>>[] = []
  const completions: ReturnType<typeof request<CompleteData, [CommunityMediaContext, string]>>[] = []
  const cancellations: ReturnType<typeof request<{ cancelledImageIds: readonly string[] }, [CommunityMediaContext, readonly string[]]>>[] = []
  const order: string[] = []
  const images = new Map<string, CommunityImageInspection>()
  const converted = new Map<string, string>()
  const chooseCalls: { source: 'album' | 'camera', count: number }[] = []
  const inspectCalls: string[] = []
  const handoffs: string[][] = []
  let pick: CommunityMediaPick = { status: 'selected', paths: [] }
  let now = 100
  let credential: IdentityCredential | null = null
  let sequence = 0
  const storage: CommunityMediaStorage = {
    reserve(...args) {
      const task = request<CommunityImageLease, ReserveArgs>(...args)
      order.push(`reserve:${args[1].localImageId}`)
      reserveRequests.push(task)
      return task
    },
    upload(...args) {
      const task = request<void, UploadArgs>(...args)
      order.push(`upload:${args[0].imageId}`)
      transfers.push(task)
      return task
    },
    complete(context, imageId) {
      const task = request<CompleteData, [CommunityMediaContext, string]>(context, imageId)
      order.push(`complete:${imageId}`)
      completions.push(task)
      return task
    },
    cancel(context, imageIds) {
      const task = request<{ cancelledImageIds: readonly string[] }, [CommunityMediaContext, readonly string[]]>(context, imageIds)
      order.push(`cancel:${imageIds.join(',')}`)
      cancellations.push(task)
      // 合成 Hub 按合同回「服务端实际关闭的集合」：默认全部关闭。
      void Promise.resolve().then(() => task.resolve({ cancelledImageIds: [...imageIds] }))
      return task
    },
  }
  const draft = createCommunityMediaDraft({
    draftId: 'draft-fixture',
    createLocalImageId: () => `local-${++sequence}`,
    currentCredential: () => credential,
    now: () => now,
    media: {
      choose(source, count) {
        chooseCalls.push({ source, count })
        return Promise.resolve(pick)
      },
      inspect(path) {
        inspectCalls.push(path)
        return Promise.resolve(images.get(path) ?? readable())
      },
      convertHeic(path) {
        return Promise.resolve(converted.get(path) ?? '')
      },
    },
    storage,
  })
  return {
    draft,
    images,
    converted,
    chooseCalls,
    inspectCalls,
    order,
    storage,
    reserves: reserveRequests,
    transfers,
    completions,
    cancellations,
    handoffs,
    setPick(value: CommunityMediaPick) {
      pick = value
    },
    select(...paths: string[]) {
      pick = { status: 'selected', paths }
      return draft.select('album')
    },
    setTime(value: number) {
      now = value
    },
    login(sessionToken = 'session-a', expiresAtMs = 10_000) {
      credential = { sessionToken, expiresAtMs }
      return { status: 'ready', credential } as const
    },
    logout() {
      credential = null
    },
    handoff(imageIds: readonly string[]) {
      handoffs.push([...imageIds])
    },
  }
}
