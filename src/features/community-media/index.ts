import type {
  CommunityBoundDraftImage,
  CommunityDraftImage,
  CommunityImageSelectionFailure,
  CommunityImageSource,
  CommunityMediaContext,
  CommunityMediaDependencies,
  CommunityMediaDraft,
  CommunityMediaRequest,
  CommunityMediaSelection,
  CommunityMediaSnapshot,
  CommunityMediaUploadFailure,
  CommunityMediaUploadResult,
  MediaUploadCause,
} from './contracts.ts'
import type { LocalImage } from './selection.ts'
import { COMMUNITY_MAX_IMAGES, prepareCommunityImage } from './selection.ts'

/**
 * 从平台层抛出的错误里读出「用户可行动的分类」。
 *
 * 不引平台错误类：那是宿主适配层的实现细节，业务层只认它承诺的那个字段。
 * 读不到（旧适配层或非本模块错误）时返回 `undefined`，页面按「可重试」处理——
 * 不确定就保留恢复手段，不凭猜收走。
 */
function uploadCauseOf(error: unknown): MediaUploadCause | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined
  }
  const cause = (error as { uploadCause?: unknown }).uploadCause
  return cause === 'not-signed-in' || cause === 'retryable' || cause === 'rejected'
    || cause === 'unavailable' || cause === 'fault'
    ? cause
    : undefined
}

export type {
  CommunityBoundDraftImage,
  CommunityDraftImage,
  CommunityImageInspection,
  CommunityImageLease,
  CommunityImageMime,
  CommunityImageReservation,
  CommunityImageSelectionFailure,
  CommunityImageSource,
  CommunityMediaContext,
  CommunityMediaDependencies,
  CommunityMediaDraft,
  CommunityMediaPick,
  CommunityMediaRequest,
  CommunityMediaSelection,
  CommunityMediaSnapshot,
  CommunityMediaSource,
  CommunityMediaStorage,
  CommunityMediaUploadFailure,
  CommunityMediaUploadResult,
} from './contracts.ts'
export { COMMUNITY_MAX_IMAGE_BYTES, COMMUNITY_MAX_IMAGES } from './selection.ts'

interface DraftEntry {
  readonly localImageId: string
  readonly image: LocalImage
  failure?: CommunityMediaUploadFailure
  /** 用户可行动的分类；由平台层在抛错时定下，页面据此决定是否给重试入口。 */
  cause?: MediaUploadCause
  issue?: true
  reservation?: { readonly sessionToken: string, readonly imageId: string }
  // 服务端确认关闭后的旧槽位；重新预留同一本地图时作为 `replacesImageId` 指明它。
  releasedImageId?: string
  asset?: {
    readonly sessionToken: string
    readonly imageId: string
    readonly expiresAtMs: number
  }
}

function isLocalImage(entry: DraftEntry | CommunityBoundDraftImage): entry is DraftEntry {
  return 'image' in entry
}

interface UploadRun {
  readonly context: CommunityMediaContext
  readonly outcome: Promise<CommunityMediaUploadResult>
  readonly resolve: (result: CommunityMediaUploadResult) => void
  readonly stopped: Promise<void>
  readonly stop: () => void
  current?: DraftEntry
  request?: CommunityMediaRequest<unknown>
  handingOff?: boolean
}

const cancelled = 'cancelled'
const authRequired = 'auth-required'

function abort(request?: CommunityMediaRequest<unknown>): void {
  try {
    request?.abort()
  }
  catch {
    // 宿主中止失败时，轮次隔离仍须生效，避免迟到回执触发发帖。
  }
}

export function createCommunityMediaDraft(deps: CommunityMediaDependencies): CommunityMediaDraft {
  const entries: (DraftEntry | CommunityBoundDraftImage)[] = [...(deps.boundImages ?? [])]
  const allocatedIds = new Set(entries.map(entry => entry.localImageId))
  const restrictChanges = deps.boundImages?.some(image => image.issue) === true
  const listeners = new Set<(snapshot: CommunityMediaSnapshot) => void>()
  let active: UploadRun | undefined
  let selecting = false
  let discarded = false
  let cleanup: Promise<void> | undefined
  let snapshotVersion = 0

  function fresh(expiresAtMs: number): boolean {
    return Number.isSafeInteger(expiresAtMs) && expiresAtMs > deps.now()
  }

  function currentToken(): string | undefined {
    const credential = deps.currentCredential()
    return credential && fresh(credential.expiresAtMs) ? credential.sessionToken : undefined
  }

  function readyAsset(entry: DraftEntry, token: string | undefined) {
    const asset = entry.asset
    return asset && asset.sessionToken === token && fresh(asset.expiresAtMs) ? asset : undefined
  }

  function release(removed: readonly DraftEntry[]): void {
    const sessionToken = currentToken()
    if (!sessionToken || !removed.length) {
      return
    }
    const { draftId, expectedRevision } = deps
    const context: CommunityMediaContext = { draftId, sessionToken, ...(expectedRevision === undefined ? {} : { expectedRevision }) }
    const reserved = removed.flatMap(entry => entry.reservation?.sessionToken === sessionToken ? [entry.reservation.imageId] : [])
    if (!reserved.length) {
      return
    }
    // 新一轮预留同一本地图时，先等批量取消结算，避免撤销重试刚复用的槽位。
    cleanup = (cleanup ?? Promise.resolve()).then(async () => {
      if (currentToken() !== sessionToken) {
        return
      }
      const { cancelledImageIds } = await deps.storage.cancel(context, reserved).promise
      const cancelled = new Set(cancelledImageIds)
      for (const entry of removed) {
        const imageId = entry.reservation?.imageId
        if (!imageId || entry.reservation?.sessionToken !== sessionToken || !cancelled.has(imageId)) {
          // 服务端未确认关闭（占用中、异主或结果未知）时保留原预留，不能当作可复用槽位。
          continue
        }
        entry.reservation = undefined
        entry.releasedImageId = imageId
      }
    }).catch(() => {
      // 请求未到达时由服务端租约回收剩余对象。
    })
  }

  function getSnapshot(): CommunityMediaSnapshot {
    const token = currentToken()
    const images = entries.map((entry): CommunityDraftImage | CommunityBoundDraftImage => {
      if ('status' in entry) {
        return entry
      }
      const image = { localImageId: entry.localImageId, ...entry.image }
      if (active?.current === entry) {
        return { ...image, status: 'uploading' }
      }
      const marked = entry.issue === true ? { issue: true } as const : {}
      if (readyAsset(entry, token)) {
        return { ...image, ...marked, status: 'uploaded' }
      }
      return entry.failure
        ? {
            ...image,
            ...marked,
            status: 'failed',
            reason: entry.failure,
            ...(entry.cause === undefined ? {} : { cause: entry.cause }),
          }
        : { ...image, ...marked, status: 'local' }
    })
    return {
      images,
      remaining: COMMUNITY_MAX_IMAGES - images.length,
      uploadedCount: images.filter(image => image.status === 'uploaded' || image.status === 'bound').length,
      status: active ? 'uploading' : selecting ? 'selecting' : 'idle',
    }
  }

  function publish(): void {
    if (listeners.size === 0) {
      return
    }
    const version = ++snapshotVersion
    const snapshot = getSnapshot()
    for (const listener of [...listeners]) {
      if (version !== snapshotVersion) {
        break
      }
      try {
        if (listeners.has(listener)) {
          listener(snapshot)
        }
      }
      catch {
        // 视图回调属于外部，单个回调异常不能中断上传或其他订阅者的状态更新。
      }
    }
  }

  async function select(source: CommunityImageSource, replaceId?: string): Promise<CommunityMediaSelection> {
    if (active || selecting || discarded) {
      return { status: 'busy' }
    }
    const replacement = replaceId === undefined ? undefined : entries.find(entry => entry.localImageId === replaceId)
    // 被标记的问题图正是要替换的对象；受限制的改动只允许落在问题图上。
    if (replaceId !== undefined && !replacement) {
      return { status: 'busy' }
    }
    if (restrictChanges && (!replacement || ('status' in replacement && !replacement.issue))) {
      return { status: 'busy' }
    }
    const count = replacement ? 1 : COMMUNITY_MAX_IMAGES - entries.length
    if (count === 0) {
      return { status: 'limit' }
    }
    selecting = true
    publish()
    const issues: { index: number, reason: CommunityImageSelectionFailure }[] = []
    let addedCount = 0
    try {
      const pick = await deps.media.choose(source, count)
      if (discarded) {
        return { status: 'cancelled' }
      }
      if (pick.status !== 'selected') {
        return pick
      }
      for (const [index, path] of pick.paths.entries()) {
        if (addedCount === count) {
          break
        }
        const image = await prepareCommunityImage(deps.media, path)
        if (discarded) {
          return { status: 'cancelled' }
        }
        if (typeof image === 'string') {
          issues.push({ index, reason: image })
          continue
        }
        const localImageId = deps.createLocalImageId()
        if (!localImageId.trim() || allocatedIds.has(localImageId)) {
          issues.push({ index, reason: 'processing-failed' })
          continue
        }
        allocatedIds.add(localImageId)
        const entry = { localImageId, image }
        if (replacement) {
          entries.splice(entries.indexOf(replacement), 1, entry)
          if (!('status' in replacement)) {
            release([replacement])
          }
        }
        else {
          entries.push(entry)
        }
        addedCount++
      }
      return { status: 'added', addedCount, issues }
    }
    catch {
      return { status: 'selection-failed' }
    }
    finally {
      selecting = false
      publish()
    }
  }

  function editableIndex(localImageId: string): number {
    return active || selecting || discarded ? -1 : entries.findIndex(entry => entry.localImageId === localImageId)
  }

  function checkActive(run: UploadRun): void {
    if (active !== run) {
      throw cancelled
    }
    const token = currentToken()
    if (active !== run) {
      throw cancelled
    }
    if (token !== run.context.sessionToken) {
      throw authRequired
    }
  }

  async function waitFor<T>(run: UploadRun, open: () => CommunityMediaRequest<T>): Promise<T> {
    checkActive(run)
    const request = open()
    const pending = Promise.race([
      request.promise,
      run.stopped.then(() => { throw cancelled }),
    ])
    if (active === run) {
      run.request = request
    }
    else {
      // 宿主可能在创建任务时同步触发取消，此时取消入口还拿不到任务句柄。
      abort(request)
    }
    try {
      const value = await pending
      checkActive(run)
      return value
    }
    finally {
      run.request = undefined
    }
  }

  async function uploadImage(run: UploadRun, entry: DraftEntry): Promise<void> {
    run.current = entry
    entry.failure = undefined
    entry.cause = undefined
    publish()

    const { context } = run
    const { localImageId, image: { path, sizeBytes, mime }, releasedImageId } = entry
    let stage: CommunityMediaUploadFailure = 'reserve'
    try {
      if (releasedImageId !== undefined) {
        // 只有「替换已被确认关闭的旧槽」需要等服务端结算，其余图片照常前进。
        await (cleanup ? Promise.race([cleanup, run.stopped]) : Promise.resolve())
      }
      const slot = await waitFor(run, () => deps.storage.reserve(context, {
        localImageId,
        sizeBytes,
        mime,
        ...(releasedImageId === undefined ? {} : { replacesImageId: releasedImageId }),
      }))
      checkActive(run)
      if (slot.localImageId !== localImageId || !slot.imageId || !fresh(slot.expiresAtMs)) {
        entry.failure = 'reserve'
        return
      }
      entry.releasedImageId = undefined
      entry.reservation = { sessionToken: context.sessionToken, imageId: slot.imageId }
      let expiresAtMs = slot.expiresAtMs
      if (!slot.uploaded) {
        stage = 'upload'
        await waitFor(run, () => deps.storage.upload(slot, path))
        stage = 'complete'
        const receipt = await waitFor(run, () => deps.storage.complete(context, slot.imageId))
        checkActive(run)
        if (receipt.state !== 'ready' || receipt.imageId !== slot.imageId || !fresh(receipt.expiresAtMs)) {
          entry.failure = 'complete'
          return
        }
        expiresAtMs = receipt.expiresAtMs
      }
      entry.asset = { sessionToken: context.sessionToken, imageId: slot.imageId, expiresAtMs }
    }
    catch (error) {
      checkActive(run)
      entry.failure = stage
      // 分类在平台层抛错时就定了；这里只透传，不在业务层重新推断原因字符串。
      entry.cause = uploadCauseOf(error)
    }
    finally {
      run.current = undefined
      if (active === run) {
        publish()
      }
    }
  }

  function finish(run: UploadRun, result: CommunityMediaUploadResult): void {
    if (active !== run) {
      return
    }
    active = undefined
    if (result.status === cancelled) {
      run.stop()
      abort(run.request)
      if (!discarded) {
        release(entries.filter(isLocalImage).filter(entry => !readyAsset(entry, run.context.sessionToken)))
      }
    }
    run.resolve(result)
    publish()
  }

  async function upload(run: UploadRun, onReady?: (imageIds: readonly string[]) => void): Promise<void> {
    const { sessionToken } = run.context
    try {
      // 零图和全部复用时也先返回在途结果，同步重复确认才能共享同一轮。
      await (cleanup ? Promise.race([cleanup, run.stopped]) : Promise.resolve())
      for (const entry of entries) {
        checkActive(run)
        if (!('status' in entry) && !readyAsset(entry, sessionToken)) {
          await uploadImage(run, entry)
        }
      }
      checkActive(run)
      const imageIds: string[] = []
      const localImageIds: string[] = []
      for (const entry of entries) {
        if ('status' in entry) {
          imageIds.push(entry.imageId)
          continue
        }
        const asset = readyAsset(entry, sessionToken)
        if (asset) {
          imageIds.push(asset.imageId)
        }
        else {
          entry.failure ??= 'expired'
          localImageIds.push(entry.localImageId)
        }
      }
      if (localImageIds.length > 0) {
        finish(run, { status: 'failed', localImageIds })
        return
      }
      run.handingOff = true
      try {
        onReady?.([...imageIds])
        finish(run, { status: 'ready', imageIds })
      }
      catch (error) {
        finish(run, { status: 'handoff-failed', error })
      }
    }
    catch (error) {
      if (error === authRequired || error === cancelled) {
        finish(run, { status: error })
      }
      else {
        finish(run, { status: 'failed', localImageIds: entries.map(entry => entry.localImageId) })
      }
    }
  }

  return {
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    select,
    moveToCover(localImageId) {
      if (restrictChanges) {
        return false
      }
      const index = editableIndex(localImageId)
      if (index <= 0) {
        return index === 0
      }
      const [cover] = entries.splice(index, 1)
      entries.unshift(cover)
      publish()
      return true
    },
    remove(localImageId) {
      const index = editableIndex(localImageId)
      const entry = entries[index]
      if (!entry || (restrictChanges && 'status' in entry && !entry.issue)) {
        return false
      }
      const [removed] = entries.splice(index, 1)
      if (!('status' in removed)) {
        release([removed])
      }
      publish()
      return true
    },
    markIssue(imageIds) {
      if (!imageIds.length) {
        return false
      }
      const wanted = new Set(imageIds)
      let marked = false
      for (const entry of entries) {
        if ('status' in entry) {
          continue
        }
        const imageId = entry.asset?.imageId ?? entry.reservation?.imageId
        if (imageId && wanted.has(imageId)) {
          entry.issue = true
          marked = true
        }
      }
      if (marked) {
        publish()
      }
      return marked
    },
    confirmUpload(confirmation, onReady) {
      if (confirmation.status !== 'ready') {
        return Promise.resolve({ status: 'confirmation-required' })
      }
      const { sessionToken, expiresAtMs } = confirmation.credential
      if (!sessionToken || !fresh(expiresAtMs) || currentToken() !== sessionToken) {
        return Promise.resolve({ status: authRequired })
      }
      if (active) {
        return active.context.sessionToken === sessionToken ? active.outcome : Promise.resolve({ status: 'busy' })
      }
      if (selecting || discarded) {
        return Promise.resolve({ status: 'busy' })
      }
      let resolve!: UploadRun['resolve']
      let stop!: UploadRun['stop']
      const outcome = new Promise<CommunityMediaUploadResult>((settle) => {
        resolve = settle
      })
      const stopped = new Promise<void>((settle) => {
        stop = settle
      })
      const run = { context: { draftId: deps.draftId, sessionToken, ...(deps.expectedRevision === undefined ? {} : { expectedRevision: deps.expectedRevision }) }, outcome, resolve, stopped, stop }
      active = run
      publish()
      void upload(run, onReady)
      return outcome
    },
    cancelUpload() {
      if (!active || active.handingOff) {
        return false
      }
      finish(active, { status: cancelled })
      return true
    },
    discard() {
      if (active?.handingOff) {
        return
      }
      discarded = true
      if (active) {
        finish(active, { status: cancelled })
      }
      release(entries.splice(0).filter(isLocalImage))
      publish()
    },
  }
}
