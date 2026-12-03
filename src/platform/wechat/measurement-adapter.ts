import type { MeasurementConnection, PhaseLimits } from '../../features/speed-test/candidate-measurement.ts'
import type { RoundCandidate, RoundClock, RoundIdentity, RoundOperation } from '../../features/speed-test/candidate-round-contract.ts'
import type { CandidateControlReading, V1MeasurementAdapter } from '../../features/speed-test/home/v1-round.ts'

// speedtest.cn 的 ver=2 节点（节点协议版本，与下面的口径令牌版本无关）：延迟走 wss /ws 的
// 文本回显，上传走同主机同端口的 HTTPS /upload。下载走批次级下载源（镜像或节点的精确文件
// URL），不再由候选声明，也不与 socket 同源；协议来自 T5 实测报告。
export const SPEEDTEST_CN_V3_ADAPTER_ID = 'speedtest-cn-v3'

// 上报口径令牌。Hub 用 `(nodeId, methodId)` 给比较与榜单分组，`methodId` 必须是 1–128 位的
// `[A-Za-z0-9._-]` 版本令牌；这份装配只有一种采集实现，Hub 也用同一个标识发布候选，
// 因此这里的值取该实现的适配标识。换采集实现时本常量与 `SPEEDTEST_CN_V3_ADAPTER_ID` 必须
// 同步改，否则新旧口径的成绩会被归到同一组。
//
// v2 → v3 是因为读数不再是同一个量：延迟从「三次往返取中位数」改为「三次取最小值（单次
// 超时 2.5 秒）」，下行从单连接改为并行多连接合计。两类读数混在同一组会让比较与榜单失真，
// 所以不保留 v2 作为别名或兼容分支，旧读数只按旧令牌留档。
export const SPEEDTEST_CN_V3_METHOD_ID = SPEEDTEST_CN_V3_ADAPTER_ID

const SOCKET_PATH = '/ws'
const UPLOAD_PATH = '/upload'
// 下载请求上的 `size` 与 `r` 只是请求提示：节点按 `size` 决定回传多少，镜像忽略它照样回整个文件；
// `r` 让四条并发连接各自成为一个独立缓存键，避免宿主把同 URL 的请求合并成一次传输。
// 两者都不参与有界采样，样本边界只由 `limits.deadlineMs` 与 `limits.maxBytes` 决定。
const DOWNLOAD_MARKER = 'download'
// 上传按段发送的定长字节数（段长上限）。wx.request 没有上传进度回调，只能逐段拿回执累加；
// 段大小独立成常量并可由调用方注入，便于测试用小段验证内存与回执语义。
//
// 段长同时是「一段能不能在窗口内跑完」的分母：固定 8 MiB 时，10 秒窗口要求上行持续
// ≥ 6.7 Mbps，否则一段都完不成，`settleAtDeadline` 只能判该方向无读数。手机上行远低于
// 这个值并不罕见，所以生产态改为自适应：首段取小值保证至少有一次回执，之后按实测速率
// 把每段钳到约 `UPLOAD_SEGMENT_TARGET_MS`。注入段长时仍按注入值固定，测试口径不变。
const UPLOAD_SEGMENT_BYTES = 8 * 1024 * 1024
const UPLOAD_FIRST_SEGMENT_BYTES = 512 * 1024
const UPLOAD_MIN_SEGMENT_BYTES = 256 * 1024
// 每段的目标耗时。取 1.5 秒：既让窗口末尾的余量不超过一段，也不把速率估计摊到太短的样本上。
const UPLOAD_SEGMENT_TARGET_MS = 1_500
const RECEIPT = /^upload size:(\d+)$/
// 下行并发连接数。官方下行默认 6 连接（`setMaxConnect`），但微信文档给出的 `wx.request`
// 并发上限是 10，超出上限的请求排队而不是报错——排队会把首块时间往后推，读数反而偏低。
// 测速期间宿主和业务仍可能有在途请求（候选请求刚结束、上报在后），因此取 4 留余量。
// 目标基础库上的可用并发数还没有实测证据：补测后只改这一处，或由 `downloadConnections` 注入。
const DOWNLOAD_CONNECTIONS = 4
// 下载请求的 User-Agent。TUNA 镜像对没有 UA 的请求直接回 403（实测：无 UA → 403，任意 UA → 200
// 且仍忽略 `size`）。不依赖宿主默认 UA：显式给出一个稳定值；宿主若忽略该头，它自己的
// MicroMessenger UA 同样能被接受。需要真机确认宿主是否透传该头。
const DOWNLOAD_USER_AGENT = 'precision-speed/1.0'

interface HostResponse {
  readonly statusCode: number
  readonly data: unknown
  readonly header: Readonly<Record<string, unknown>>
}

// 下行的一条并发连接。失败连接的分块与时间都不计入样本，成功连接以宿主回传的正文长度为准。
interface DownloadLane {
  task?: MeasurementRequestTask
  state: 'open' | 'ok' | 'failed'
  chunkBytes: number
  bodyBytes?: number
  firstAt?: number
  lastAt?: number
  doneAt?: number
}

export interface MeasurementRequestOptions {
  readonly url: string
  readonly method: 'GET' | 'POST'
  readonly data?: ArrayBuffer
  readonly header: Readonly<Record<string, string>>
  readonly timeout: number
  // 宿主和工具都不得改写目标：吞吐样本只能来自候选声明的精确 origin。
  readonly redirect: 'manual'
  readonly enableCache: false
  readonly enableProfile: false
  readonly enableChunked: boolean
  readonly dataType: 'other'
  readonly responseType: 'arraybuffer'
  readonly success: (response: HostResponse) => void
  readonly fail: (error: { readonly errMsg: string }) => void
  readonly complete: () => void
}

export interface MeasurementRequestTask {
  abort: () => void
  onChunkReceived?: (listener: (result: { readonly data: ArrayBuffer }) => void) => void
  offChunkReceived?: (listener?: (result: { readonly data: ArrayBuffer }) => void) => void
}

export type MeasurementRequest = (options: MeasurementRequestOptions) => MeasurementRequestTask

export interface MeasurementSocketTask {
  onOpen: (listener: () => void) => void
  onMessage: (listener: (result: { readonly data: string | ArrayBuffer }) => void) => void
  onClose: (listener: (result: { readonly code: number, readonly reason: string }) => void) => void
  onError: (listener: (error: unknown) => void) => void
  send: (options: { readonly data: string }) => void
  close: (options: { readonly code?: number }) => void
}

export interface MeasurementConnectSocketOptions {
  readonly url: string
  // 协议明确不协商扩展；关闭压缩避免宿主悄悄解压正文影响字节计数。
  readonly perMessageDeflate: false
  readonly timeout: number
}

export type MeasurementConnectSocket = (options: MeasurementConnectSocketOptions) => MeasurementSocketTask

export interface WechatMeasurementAdapterOptions {
  readonly clock: RoundClock
  readonly request?: MeasurementRequest
  readonly connectSocket?: MeasurementConnectSocket
  // 防缓存参数只用于让节点不去命中入口缓存，不参与任何事实。
  readonly random?: () => number
  // 上传段长；缺省 8 MiB。只影响单次请求的载荷与内存峰值，不改变预算或回执校验。
  readonly uploadSegmentBytes?: number
  // 下行并发连接数；缺省 `DOWNLOAD_CONNECTIONS`。只影响单次测量的分路数，不改变预算语义。
  readonly downloadConnections?: number
}

const hostRequest: MeasurementRequest = options => wx.request<ArrayBuffer>(options)
const hostConnectSocket: MeasurementConnectSocket = options => wx.connectSocket(options)

function rejected(message: string): RoundOperation<never> {
  return {
    // 已进入 rejected 状态的 Promise 在此同步登记一次，避免调用方在挂载 result 前就同步等待时
    // 产生未处理拒绝告警；调用方自己的 await/catch 仍是唯一消费点。
    result: Promise.reject(new Error(message)).catch(() => {
      throw new Error(message)
    }),
    cancel() {},
  }
}

function pathOf(url: string): string | undefined {
  const match = /^[a-z]+:\/\/[^/]+(\/[^?#]*)?$/i.exec(url)
  return match ? (match[1] ?? '/') : undefined
}

// 只接受候选声明的固定端点形状：宿主在 redirect:'manual' 下遇到 3xx 会结束本次请求，
// 适配器再按状态码判失败，保证上传数据不会来自被改写的目标。
// T5 实测要求 socket 与 upload 同主机、同端口、各固定路径；少一项就无从证明样本来自声明节点。
// 下载源不在这条检查里：它与 candidates 同级（`CandidateBatch.download`），镜像和节点本来就是
// 两台不同主机，路径也不是 /download，既不能纳入同源判断，也不能由 socket 推导。
function hasSameAuthority(candidate: RoundCandidate): boolean {
  const { socket, upload } = candidate
  if (!upload) {
    return false
  }
  return socket.hostname === upload.hostname && socket.effectivePort === upload.effectivePort
    && pathOf(socket.url) === SOCKET_PATH && pathOf(upload.url) === UPLOAD_PATH
}

// 端点指纹只用于把同一轮的事实绑定到同一组宿主地址，不承载任何凭据或服务器认可。
// 它只覆盖 socket 与 upload：下载源属于批次，随 identity 绑定（`RoundIdentity.download`），
// 否则换一个下载源就会让同一个节点的指纹分裂，旧成绩也会按镜像各归一组。
// 这里用两路 32 位 FNV-1a 拼成 16 位十六进制，避免在小程序宿主假定存在 crypto 或大整数。
function fingerprint(candidate: RoundCandidate): string {
  const parts = [SPEEDTEST_CN_V3_ADAPTER_ID, candidate.socket.url, candidate.upload?.url ?? '']
  const lane = (seed: number) => {
    let hash = seed
    for (const part of parts) {
      for (let index = 0; index < part.length; index++) {
        hash ^= part.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193)
      }
      hash ^= 0x2F
      hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16).padStart(8, '0')
  }
  return `${lane(0x811C9DC5)}${lane(0x9E3779B9)}`
}

function ascii(body: ArrayBuffer): string {
  const bytes = new Uint8Array(body)
  let text = ''
  for (const byte of bytes) {
    text += String.fromCharCode(byte)
  }
  return text
}

function fact(
  identity: RoundIdentity,
  direction: 'download' | 'upload',
  values: Readonly<Record<string, unknown>>,
): unknown {
  return Object.freeze({
    snapshotVersion: identity.snapshotVersion,
    endpointFingerprint: identity.endpointFingerprint,
    measurementRound: identity.measurementRound,
    direction,
    validEnd: true,
    ...values,
  })
}

export function createWechatMeasurementAdapter(options: WechatMeasurementAdapterOptions): V1MeasurementAdapter {
  const { clock } = options
  const request = options.request ?? hostRequest
  const connectSocket = options.connectSocket ?? hostConnectSocket
  const random = options.random ?? Math.random

  // 一次连接只服务调用方给出的阶段：控制单次往返，吞吐单次请求。任何一次取消、
  // 超时或失败都封存本次结果，迟到回调不得再构造事实。
  function control(input: {
    readonly purpose: 'selection' | 'latency'
    readonly candidate: RoundCandidate
    readonly identity: RoundIdentity
    readonly deadlineMs: number
  }): RoundOperation<CandidateControlReading> {
    const { candidate, identity, deadlineMs } = input
    if (candidate.control.kind !== 'socket' || deadlineMs <= clock.now()) {
      return rejected('control unavailable')
    }
    let socket: MeasurementSocketTask | undefined
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let sentAt = 0
    let sent = ''
    let resolve!: (reading: CandidateControlReading) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<CandidateControlReading>((onSuccess, onFailure) => {
      resolve = onSuccess
      reject = onFailure
    })

    const detach = () => {
      const cancel = cancelWatchdog
      cancelWatchdog = undefined
      cancel?.()
    }
    const close = () => {
      try {
        socket?.close({ code: 1000 })
      }
      catch {
        // 已释放或半开连接的再次关闭不影响已封存的结果。
      }
      socket = undefined
    }
    const fail = () => {
      if (settled) {
        return
      }
      settled = true
      detach()
      close()
      reject(new Error('control failed'))
    }
    const succeed = () => {
      if (settled) {
        return
      }
      const receivedAt = clock.now()
      // 服务端对文本帧原样回显；只接受本帧内容的回显，避免把代理页或错误页当往返。
      const elapsedMs = receivedAt - sentAt
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || elapsedMs > deadlineMs - sentAt) {
        fail()
        return
      }
      settled = true
      detach()
      close()
      resolve(Object.freeze({
        snapshotVersion: identity.snapshotVersion,
        endpointFingerprint: identity.endpointFingerprint,
        measurementRound: identity.measurementRound,
        validEnd: true as const,
        elapsedMs,
      }))
    }

    try {
      socket = connectSocket({
        url: candidate.socket.url,
        perMessageDeflate: false,
        timeout: Math.max(1, deadlineMs - clock.now()),
      })
      socket.onOpen(() => {
        if (settled) {
          return
        }
        if (clock.now() >= deadlineMs) {
          fail()
          return
        }
        sentAt = clock.now()
        sent = `PING ${sentAt}`
        try {
          socket?.send({ data: sent })
        }
        catch {
          fail()
        }
      })
      socket.onMessage(({ data }) => {
        if (settled) {
          return
        }
        if (typeof data !== 'string' || data.includes('ERROR')) {
          fail()
          return
        }
        if (data !== sent) {
          fail()
          return
        }
        succeed()
      })
      socket.onClose(() => fail())
      socket.onError(() => fail())
    }
    catch {
      fail()
    }

    const remaining = Math.max(0, deadlineMs - clock.now())
    cancelWatchdog = clock.schedule(remaining, fail)

    return {
      result,
      cancel() {
        // 取消先封存再关闭，杜绝取消后 onMessage 再产出读数。
        if (settled) {
          return
        }
        settled = true
        detach()
        close()
        reject(new Error('control cancelled'))
      },
    }
  }

  function download(identity: RoundIdentity, limits: PhaseLimits): RoundOperation<unknown> {
    const { deadlineMs, maxBytes } = limits
    const endpoint = identity.download
    if (!endpoint || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || deadlineMs <= clock.now()) {
      return rejected('download unavailable')
    }
    const startedAt = clock.now()
    const injected = options.downloadConnections
    const connectionCount = Math.max(1, Math.floor(
      typeof injected === 'number' && Number.isSafeInteger(injected) && injected > 0 ? injected : DOWNLOAD_CONNECTIONS,
    ))
    // 每条连接各自领一份分摊预算，只作为请求提示下发；镜像会忽略它并回整个文件，
    // 所以样本边界不靠它，靠下面的到点结算与字节上限。
    const bytesPerConnection = Math.max(Math.ceil(maxBytes / connectionCount), 1)
    const lanes: DownloadLane[] = []
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<unknown>((onSuccess, onFailure) => {
      resolve = onSuccess
      reject = onFailure
    })

    const countedBytes = (lane: DownloadLane): number => {
      if (lane.state === 'failed') {
        return 0
      }
      // 成功回调里的正文是宿主实际交付给客户端的字节，优先于分块累计；两者都不信 Content-Length。
      return lane.bodyBytes ?? lane.chunkBytes
    }
    // 首块取所有计入连接中最早的到达时间，末块取最晚的：多连接的首字节等待与收尾不对齐时，
    // 只有这个区间才是全部连接共同在传输的时间。
    const windowStart = (): number | undefined => {
      let earliest: number | undefined
      for (const lane of lanes) {
        if (lane.state === 'failed' || lane.firstAt === undefined) {
          continue
        }
        earliest = earliest === undefined ? lane.firstAt : Math.min(earliest, lane.firstAt)
      }
      return earliest
    }
    const windowEnd = (): number | undefined => {
      let latest: number | undefined
      for (const lane of lanes) {
        if (lane.state === 'failed' || lane.lastAt === undefined) {
          continue
        }
        latest = latest === undefined ? lane.lastAt : Math.max(latest, lane.lastAt)
      }
      return latest
    }

    const stop = (abort: boolean) => {
      const cancel = cancelWatchdog
      cancelWatchdog = undefined
      cancel?.()
      if (abort) {
        for (const lane of lanes) {
          try {
            lane.task?.abort()
          }
          catch {
            // 宿主拒绝重复中止时，已封存的结果不得恢复。
          }
        }
      }
    }
    const fail = () => {
      if (settled) {
        return
      }
      settled = true
      stop(true)
      reject(new Error('download failed'))
    }
    // 字节从首块到达算起，与本轮候选层的 elapsedMs 口径一致（以阶段计划起点的外层再核一次截止）。
    const succeed = (bytes: number, finishedAt: number) => {
      if (settled) {
        return
      }
      const from = windowStart() ?? startedAt
      const elapsedMs = finishedAt - from
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes
        || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || finishedAt > deadlineMs) {
        fail()
        return
      }
      settled = true
      stop(true)
      resolve(fact(identity, 'download', { effectiveBytes: bytes, elapsedMs }))
    }
    // 多连接合计：一条连接失败或被中止时，它已收到的分块不计入样本，与单连接版本里
    // 「请求失败即这个方向无读数」保持一致；只要还有连接在跑，就不因个别连接失败提前收尾。
    const settlement = (finishedAt?: number) => {
      if (settled) {
        return
      }
      const bytes = lanes.reduce((sum, lane) => sum + countedBytes(lane), 0)
      const from = windowStart() ?? startedAt
      // 全部连接都结束后用最晚的连接完成时间结算；到点结算用窗口内最晚的分块时间，避免定时器
      // 晚触发把样本挤到窗口外。
      const to = finishedAt ?? windowEnd()
      // 各连接各自按分摊额请求，正文可能越过合计预算；样本本身按方向预算封顶。
      if (bytes > 0 && to !== undefined && to > from) {
        succeed(Math.min(bytes, maxBytes), to)
        return
      }
      // 窗口内一个字节都没收到（或只在一个时刻收到）才判无读数。
      fail()
    }
    // 到点结算：时间窗里已经收到的字节就是本次方向的有效样本，不能因为没达到字节上限而丢掉。
    const settleAtDeadline = () => settlement()
    // 所有连接都有了结论（成功或失败）时才能定案：部分失败降级为已收到的字节。
    const settleIfDrained = () => {
      if (settled || lanes.some(lane => lane.state === 'open')) {
        return
      }
      let lastDoneAt: number | undefined
      for (const lane of lanes) {
        if (lane.doneAt === undefined) {
          continue
        }
        lastDoneAt = lastDoneAt === undefined ? lane.doneAt : Math.max(lastDoneAt, lane.doneAt)
      }
      settlement(lastDoneAt)
    }

    const laneFailed = (lane: DownloadLane) => {
      if (settled || lane.state !== 'open') {
        return
      }
      lane.state = 'failed'
      try {
        lane.task?.abort()
      }
      catch {
        // 宿主拒绝重复中止时，已封存的结果不得恢复。
      }
      settleIfDrained()
    }
    const laneSucceeded = (lane: DownloadLane, bodyBytes: number | undefined, at: number) => {
      if (settled || lane.state !== 'open') {
        return
      }
      // 宿主在窗口之后才报告结束：仍按窗口内已收字节结算，不用超出窗口的耗时。
      if (at > deadlineMs) {
        settleAtDeadline()
        return
      }
      lane.state = 'ok'
      lane.doneAt = at
      if (bodyBytes !== undefined && bodyBytes > 0) {
        lane.bodyBytes = bodyBytes
      }
      settleIfDrained()
    }
    const onChunk = (lane: DownloadLane, chunk: { readonly data: ArrayBuffer }) => {
      if (settled || lane.state !== 'open') {
        return
      }
      const size = chunk.data.byteLength
      if (!Number.isSafeInteger(size) || size <= 0) {
        return
      }
      const at = clock.now()
      // 截止之后到达的分块不属于本次窗口样本，不能拉长读数。
      if (at > deadlineMs) {
        return
      }
      lane.firstAt ??= at
      lane.lastAt = at
      lane.chunkBytes += size
      const received = lanes.reduce((sum, entry) => sum + countedBytes(entry), 0)
      // 实时读数复用最终结算的起点（各连接里最早的首块到达）与累计字节，只做展示、
      // 不回写样本：首块到达时耗时还是 0，换算不出速率，从第二块起才有可展示的值。
      const windowStartAt = windowStart()
      if (windowStartAt !== undefined && at > windowStartAt) {
        limits.onProgress?.(received, at - windowStartAt)
      }
      if (received >= maxBytes) {
        // 到达预算即停，多到的尾字节不计入样本，也不继续消耗流量。
        succeed(maxBytes, at)
      }
    }

    // 先挂兜底定时器再发请求：同步结算时才能在同一处清掉它。
    const remaining = Math.max(0, deadlineMs - clock.now())
    cancelWatchdog = clock.schedule(remaining, settleAtDeadline)

    for (let index = 0; index < connectionCount; index++) {
      if (settled) {
        break
      }
      const lane: DownloadLane = { state: 'open', chunkBytes: 0 }
      lanes.push(lane)
      try {
        lane.task = request({
          // 镜像与节点共用一个请求形状：`size` 与 `r` 只作提示，谁忽略都不影响结束判据。
          url: `${endpoint.url}?size=${bytesPerConnection}&r=${random()}`,
          method: 'GET',
          header: {
            'accept': 'application/octet-stream',
            'accept-encoding': 'identity',
            'cache-control': 'no-cache, no-store, max-age=0',
            'pragma': 'no-cache',
            'user-agent': DOWNLOAD_USER_AGENT,
          },
          timeout: Math.max(1, deadlineMs - startedAt),
          redirect: 'manual',
          enableCache: false,
          enableProfile: false,
          enableChunked: true,
          dataType: 'other',
          responseType: 'arraybuffer',
          success(response) {
            if (settled || lane.state !== 'open') {
              return
            }
            if (response.statusCode !== 200) {
              laneFailed(lane)
              return
            }
            const body = response.data instanceof ArrayBuffer ? response.data : undefined
            // 8 字节 `download` 正文是存活标记，不是吞吐样本。
            if (body && body.byteLength === 8 && ascii(body) === DOWNLOAD_MARKER) {
              laneFailed(lane)
              return
            }
            laneSucceeded(lane, body?.byteLength, clock.now())
          },
          fail: () => laneFailed(lane),
          complete() {},
        })
        lane.task.onChunkReceived?.(chunk => onChunk(lane, chunk))
      }
      catch {
        laneFailed(lane)
      }
    }

    return {
      result,
      cancel() {
        if (settled) {
          return
        }
        settled = true
        stop(true)
        reject(new Error('download cancelled'))
      },
    }
  }

  function upload(candidate: RoundCandidate, identity: RoundIdentity, limits: PhaseLimits): RoundOperation<unknown> {
    const { deadlineMs, maxBytes } = limits
    const endpoint = candidate.upload
    if (!endpoint || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || deadlineMs <= clock.now()) {
      return rejected('upload unavailable')
    }
    // 分段定长上传：节点要求定长正文（chunked 上传回执 -1），而 wx.request 只在整次请求
    // 结束时给回执、没有上传进度，所以按固定长度的段串行发送，逐段累加节点确认的字节。
    // 段内复用同一缓冲区，峰值内存是段长而不是整个预算（100 MiB 预算下不会一次性分配 100 MiB）。
    const injected = options.uploadSegmentBytes
    // 注入值优先且固定不变：测试按确定段长验证回执与内存语义。生产态首段取小值。
    const fixedSegmentBytes = typeof injected === 'number' && Number.isSafeInteger(injected) && injected > 0
      ? Math.max(1, Math.min(injected, maxBytes))
      : undefined
    const scratch = new Uint8Array(fixedSegmentBytes ?? Math.min(UPLOAD_SEGMENT_BYTES, maxBytes))
    let segmentBytes = fixedSegmentBytes ?? Math.min(UPLOAD_FIRST_SEGMENT_BYTES, maxBytes)
    const url = `${endpoint.url}?r=${random()}`
    const startedAt = clock.now()
    let task: MeasurementRequestTask | undefined
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let confirmed = 0
    let firstReceiptAt: number | undefined
    let lastReceiptAt = startedAt
    // 当前在途段的起始时刻，用来按「这一段实际花了多久」调整下一段长度。
    let segmentSentAt = startedAt
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<unknown>((onSuccess, onFailure) => {
      resolve = onSuccess
      reject = onFailure
    })

    const stop = (abort: boolean) => {
      const cancel = cancelWatchdog
      cancelWatchdog = undefined
      cancel?.()
      if (abort) {
        try {
          task?.abort()
        }
        catch {
          // 宿主拒绝重复中止时，已封存的结果不得恢复。
        }
      }
    }
    const fail = () => {
      if (settled) {
        return
      }
      settled = true
      stop(true)
      reject(new Error('upload failed'))
    }
    const succeed = (finishedAt: number) => {
      if (settled) {
        return
      }
      const elapsedMs = finishedAt - startedAt
      if (!Number.isSafeInteger(confirmed) || confirmed <= 0 || confirmed > maxBytes
        || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || finishedAt > deadlineMs) {
        fail()
        return
      }
      settled = true
      stop(true)
      resolve(fact(identity, 'upload', {
        serverReceivedBytes: confirmed,
        elapsedMs,
        // 轮次由客户端生成；回执本身不携带轮次，ackRound 只能由同一轮绑定。
        ackRound: identity.measurementRound,
      }))
    }
    // 到点结算：已完成段的回执之和就是窗口内的有效样本，未完成段的回执不计入。
    const settleAtDeadline = () => {
      if (settled) {
        return
      }
      if (confirmed > 0 && lastReceiptAt > startedAt) {
        succeed(lastReceiptAt)
        return
      }
      // 一段都没完成才判无读数。
      fail()
    }

    const nextSegment = () => {
      if (settled) {
        return
      }
      const now = clock.now()
      if (now >= deadlineMs) {
        settleAtDeadline()
        return
      }
      const size = Math.min(segmentBytes, maxBytes - confirmed)
      // 只有最后一段（或自适应缩短后的段）短于缓冲区时才切出定长正文；其余段直接复用同一 ArrayBuffer。
      const body = size === scratch.byteLength ? scratch.buffer : scratch.buffer.slice(0, size)
      segmentSentAt = now
      try {
        task = request({
          url,
          method: 'POST',
          data: body,
          header: {
            'content-type': 'application/octet-stream',
            'accept': 'text/plain',
            'accept-encoding': 'identity',
            'cache-control': 'no-cache, no-store, max-age=0',
            'pragma': 'no-cache',
          },
          timeout: Math.max(1, deadlineMs - now),
          redirect: 'manual',
          enableCache: false,
          enableProfile: false,
          enableChunked: false,
          dataType: 'other',
          responseType: 'arraybuffer',
          success(response) {
            if (settled) {
              return
            }
            const at = clock.now()
            // 回执到得太晚：这一段属于窗口外，只用已完成段结算。
            if (at > deadlineMs) {
              settleAtDeadline()
              return
            }
            if (response.statusCode !== 200 || !(response.data instanceof ArrayBuffer)) {
              fail()
              return
            }
            const match = RECEIPT.exec(ascii(response.data))
            // 每段回执必须等于该段实际发送量：只靠客户端计数不能证明服务端收满。
            if (!match || Number(match[1]) !== size) {
              fail()
              return
            }
            confirmed += size
            lastReceiptAt = at
            // 自适应段长：按本段实测耗时把下一段钳到约 `UPLOAD_SEGMENT_TARGET_MS`。
            // 上行 2 Mbps 时 8 MiB 一段要 34 秒，10 秒窗口内一段都完不成，该方向会被判无读数；
            // 钳到目标耗时后它退化成 1 MiB 以内的段，窗口里至少能完成一次回执。
            if (fixedSegmentBytes === undefined) {
              const spentMs = Math.max(1, at - segmentSentAt)
              const target = Math.round(size / spentMs * UPLOAD_SEGMENT_TARGET_MS)
              segmentBytes = Math.max(UPLOAD_MIN_SEGMENT_BYTES, Math.min(UPLOAD_SEGMENT_BYTES, target))
            }
            // 实时读数以首段回执为起点，与下载同口径；首段回执时耗时还是 0，从第二段起上报。
            firstReceiptAt ??= at
            if (at > firstReceiptAt) {
              limits.onProgress?.(confirmed, at - firstReceiptAt)
            }
            if (confirmed >= maxBytes) {
              succeed(at)
              return
            }
            nextSegment()
          },
          fail,
          complete() {},
        })
      }
      catch {
        fail()
      }
    }

    // 先挂兜底定时器再发首段：同步结算时才能在同一处清掉它。
    const remaining = Math.max(0, deadlineMs - clock.now())
    cancelWatchdog = clock.schedule(remaining, settleAtDeadline)
    nextSegment()

    return {
      result,
      cancel() {
        if (settled) {
          return
        }
        settled = true
        stop(true)
        reject(new Error('upload cancelled'))
      },
    }
  }

  return {
    authorize(candidate) {
      return candidate.adapterId === SPEEDTEST_CN_V3_ADAPTER_ID && candidate.control.kind === 'socket'
        && hasSameAuthority(candidate)
        ? fingerprint(candidate)
        : undefined
    },
    control,
    open(candidate, identity): MeasurementConnection {
      // 上传端点仍来自候选：缺端点或不同源即整条候选不具备吞吐能力，两个方向都直接失败、
      // 不发任何节点请求，避免造出「一个方向有事实、另一个靠猜」的半套读数。
      // 下载源是批次级字段，缺失或形状不合法在解析时已整批拒绝，这里不重复判断，也不回退。
      if (!candidate.upload || !hasSameAuthority(candidate)) {
        return {
          download: () => rejected('throughput unavailable'),
          upload: () => rejected('throughput unavailable'),
          close() {},
        }
      }
      // 连接对象持有本阶段在途请求的中止句柄，close 时统一释放，避免离页后仍占住宿主任务。
      const releases = new Set<() => void>()
      const track = <T>(operation: RoundOperation<T>): RoundOperation<T> => {
        const release = () => operation.cancel()
        releases.add(release)
        return {
          result: operation.result.finally(() => releases.delete(release)),
          cancel: release,
        }
      }
      return {
        download: limits => track(download(identity, limits)),
        upload: limits => track(upload(candidate, identity, limits)),
        close() {
          for (const release of releases) {
            try {
              release()
            }
            catch {
              // 一个宿主任务释放失败不能跳过其余在途任务。
            }
          }
          releases.clear()
        },
      }
    },
  }
}
