import type { MeasurementConnection, PhaseLimits } from '../../features/speed-test/candidate-measurement.ts'
import type { RoundCandidate, RoundClock, RoundIdentity, RoundOperation } from '../../features/speed-test/candidate-round-contract.ts'
import type { CandidateControlReading, V1MeasurementAdapter } from '../../features/speed-test/home/v1-round.ts'

// speedtest.cn 的 ver=2 节点（节点协议版本，与下面的口径令牌版本无关）：延迟走 wss /ws 的
// 文本回显，上传走同主机同端口的 HTTPS /upload。下载走批次级下载源（直链或节点的精确文件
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
// 下行两种来源协议不同，请求形状不共用：
// - 直链（`direct`）认 `Range` 不认 `size`，按 Range 读取、每段只接受 `206`，段间累计字节；
// - 节点 `/download` 认 `size` 不认 `Range`（实测 `Range: bytes=0-1048575` 配 `size=100 MiB`
//   仍回 `200` 加完整 100 MB），只能靠响应自然结束，因此按段串行推进、逐段累计字节。
// 两种来源都是单连接：实测单连接已达 335–354 Mbps、打满线路，四连接聚合速率不变，
// 只会把流量放大四倍。
//
// 直链的段长不能写死。固定 32 MiB 时，350 Mbps 的线路上每 0.8 秒就换一次连接，
// 10 秒窗口内要重连十余次，宿主也要反复交付十几个 32 MiB 正文；真机上表现为读数逐段走低、
// 跑不到线路能力（实测 144 Mbps，同一线路单连接可达 340 Mbps）。
//
// 改为按实测速率自适应，且分两种宿主处理（由首段是否收到分块判断）：
// - 宿主在传输中回调 `onChunkReceived`：到点能用已收字节结算，在途段不必跑完，
//   段长直接取上限，一个 10 秒窗口通常只发两段。
// - 宿主只在 `success` 交付正文：到点时未完成的段会被整段丢弃，段长必须给完成留余量，
//   只按剩余窗口的一部分估，宁可多换几次连接也不能让最后一段白跑。
//   节点路径实测只可能是这一种（见 `DOWNLOAD_MARKER` 下方注释），所以它一律留余量。
const DOWNLOAD_PROBE_SEGMENT_BYTES = 1024 * 1024
const DOWNLOAD_MIN_SEGMENT_BYTES = 1024 * 1024
// 上限取 64 MiB：段长再大，宿主要为一整段准备连续正文，低内存设备上崩溃风险高于省下的重连次数。
// 它同时是内存上界——不回调分块的宿主只会在 `success` 时交付整段正文。
const DOWNLOAD_MAX_SEGMENT_BYTES = 64 * 1024 * 1024
// 只在 `success` 交付时段长只占剩余窗口的这份：留出完成余量，否则到点整段作废。
const DOWNLOAD_BUFFERED_SEGMENT_SHARE = 1 / 3
// 节点 `/download` 的八字节存活标记，只在 `size` 缺失或为 `0` 时出现。实测 `size=1` 仍回 10 MiB，
// 所以「预算低于粒度就回标记」不成立；它证明节点活着但不携带吞吐样本，按失败处理。
const DOWNLOAD_MARKER = 'download'
// 节点一次能下发的最小正文（实测）：`size` 落在 `(0, 10 MiB]` 区间时节点一律回 10 MiB。
// 它是节点下行的段长下限，也是唯一能在常见线路上 200 ms–2 s 内跑完的段长。
const DOWNLOAD_NODE_MIN_SEGMENT_BYTES = 10 * 1024 * 1024
// 与直链同口径的上限：段长就是宿主为一整段准备正文的内存峰值，低内存设备上再大风险高于收益。
const DOWNLOAD_NODE_MAX_SEGMENT_BYTES = 64 * 1024 * 1024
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
// 下载请求的 User-Agent。部分直链主机对没有 UA 的请求直接回 403（实测：无 UA → 403，任意 UA → 200），
// 不依赖宿主默认 UA：显式给出一个稳定值；宿主若忽略该头，它自己的 MicroMessenger UA
// 同样能被接受。需要真机确认宿主是否透传该头。
const DOWNLOAD_USER_AGENT = 'precision-speed/1.0'

interface HostResponse {
  readonly statusCode: number
  readonly data: unknown
  readonly header: Readonly<Record<string, unknown>>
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
  // 防缓存参数只用于节点：给 `/download?size=N` 加一个随机 `r`，避开节点入口缓存；直链走 Range，
  // 每段区间本身就是不同请求，不需要它。
  readonly random?: () => number
  // 上传段长；缺省 8 MiB。只影响单次请求的载荷与内存峰值，不改变预算或回执校验。
  readonly uploadSegmentBytes?: number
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
// 下载源不在这条检查里：它与 candidates 同级（`CandidateBatch.download`），直链和节点本来就不是
// 同一台主机，路径也不固定，既不能纳入同源判断，也不能由 socket 推导。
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
// 否则换一个下载源就会让同一个节点的指纹分裂，旧成绩也会按下载源各归一组。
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

// 传输状态只在翻转时上报：段与段之间是同步续发的（上一段的 `success` 里直接发下一段），
// 中间不存在「无传输」的间隙，所以消费方拿到的是一条干净的状态序列。每个终止路径都必须报
// false，否则仪表盘会停在本方向的最后读数上不再失效。
function transferReporter(limits: PhaseLimits): (active: boolean) => void {
  let transferring = false
  return (active) => {
    if (transferring === active) {
      return
    }
    transferring = active
    limits.onTransfer?.(active)
  }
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
    const source = identity.download.source
    // 两种来源各只有一条取址路径，不存在「候选有就用候选」的回退：
    // - `direct`：批次级地址，整轮量同一个部署方配置的文件；
    // - `node`：本候选自己的 `/download`，下行与上行落在同一节点。
    // 地址缺失说明发布方与契约不一致——DTO 已按各自模式校验，这里只是防止上游构造出错。
    const endpoint = source === 'node' ? identity.candidateDownload : identity.download
    if (!endpoint?.url || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || deadlineMs <= clock.now()) {
      return rejected('download unavailable')
    }
    // 上面已判过非空，收窄成字符串后闭包里才不用反复判。
    const downloadUrl = endpoint.url
    const startedAt = clock.now()
    // 协议按来源分派，只有两种：`direct` 直链走 Range 分段，`node` 节点认自己的 `?size=`。
    // 来源取值已由 DTO 白名单收口，未知值到不了这里；将来若要新增一种另写协议的来源，
    // 必须在此显式列出，否则它会默认落进直链路径。
    const direct = source !== 'node'
    let task: MeasurementRequestTask | undefined
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<unknown>((onSuccess, onFailure) => {
      resolve = onSuccess
      reject = onFailure
    })

    // 直链按段累计：`completedBytes` 是已通过 206 校验的完整段，`segmentBytes` 是当前在途段。
    // 在途段的字节来自真实传输，计入样本；只有服务端明确回非 206 时才丢弃它（那是错误正文）。
    let completedBytes = 0
    let segmentBytes = 0
    let segmentLastAt: number | undefined
    let offset = 0
    let lastCompletedAt: number | undefined
    // 下一段的长度。首段取探测值；此后每完成一段就按该段实测速率与剩余窗口重估一次。
    let nextSegmentBytes = DOWNLOAD_PROBE_SEGMENT_BYTES
    // 当前段发出时刻与请求时的段长，只用于在段完成时算出这一段的实测速率。
    let segmentSentAt = startedAt
    let segmentSize = DOWNLOAD_PROBE_SEGMENT_BYTES
    // 首段是否收到过流式分块。只在段长估计里用到：不回调分块的宿主只在 `success`
    // 交付正文，段必须整段跑完才拿得到，段长必须给完成留余量。
    let streamed = false
    // 节点按段串行：`nodeBytes` 是已完整返回的段之和，`nodeSegmentBytes` 是当前在途段的已收分块。
    // 宿主对非 chunked 响应不回调分块时后者恒为 0，结算只能靠已完成的段。
    let nodeBytes = 0
    let nodeSegmentBytes = 0
    let nodeLastAt: number | undefined
    // 下一段的目标长度，以及当前段的发出时刻：每完成一段就按该段实测速率重估一次。
    let nodeNextSegmentBytes = DOWNLOAD_NODE_MIN_SEGMENT_BYTES
    let nodeSegmentSentAt = startedAt

    // 窗口起点就是本方向开始传输的时刻：分块回调与段完成回调都在它之后，
    // 两条路径的字节与耗时因此覆盖同一段真实传输。不另设「首块时刻」这条时间轴——
    // 宿主的两种行为下它要么缺失，要么只与其中一种字节来源同源。
    const windowStart = (): number => startedAt
    // 结算字节按方向预算封顶：多到的尾字节不计入样本。
    const received = (): number => Math.min(
      direct ? completedBytes + segmentBytes : nodeBytes + nodeSegmentBytes,
      maxBytes,
    )
    // 分块回调与段完成回调共用这一个上报口径：同一份累计字节、同一个窗口起点。
    // 重复上报无害，轮次层已按间隔节流并检查增量单调。
    const reportProgress = (at: number) => {
      const from = windowStart()
      if (at > from) {
        limits.onProgress?.(received(), at - from)
      }
    }

    // 本方向是否有请求在途。
    const transfer = transferReporter(limits)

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
      transfer(false)
      reject(new Error('download failed'))
    }
    // 字节从本方向开始传输算起，与本轮候选层的 elapsedMs 口径一致（外层还会再核一次截止）。
    const succeed = (bytes: number, finishedAt: number) => {
      if (settled) {
        return
      }
      const elapsedMs = finishedAt - windowStart()
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes
        || !Number.isFinite(elapsedMs) || elapsedMs <= 0 || finishedAt > deadlineMs) {
        fail()
        return
      }
      settled = true
      stop(true)
      transfer(false)
      resolve(fact(identity, 'download', { effectiveBytes: bytes, elapsedMs }))
    }
    // 到点或传输中断：用已收字节结算（直链含在途段），要有正字节和正耗时才算读数。
    const settle = () => {
      if (settled) {
        return
      }
      const bytes = received()
      const to = direct ? (segmentLastAt ?? lastCompletedAt) : nodeLastAt
      if (bytes > 0 && to !== undefined && to > windowStart()) {
        succeed(bytes, to)
        return
      }
      fail()
    }
    // 服务端明确拒绝当前段（非 206 或越过文件尾的 416）：只认已完成段的字节，不把错误正文当载荷。
    const settleCompletedSegments = () => {
      if (settled) {
        return
      }
      if (completedBytes > 0 && lastCompletedAt !== undefined && lastCompletedAt > windowStart()) {
        succeed(Math.min(completedBytes, maxBytes), lastCompletedAt)
        return
      }
      fail()
    }

    // 节点某段被明确拒绝（非 200）或回了存活标记：该段正文不是载荷，只用已完整返回的段结算，
    // 首段就命中则无读数。直链的同类判断是 `settleCompletedSegments`。
    const settleNodeCompleted = () => {
      if (settled) {
        return
      }
      if (nodeBytes > 0 && nodeLastAt !== undefined && nodeLastAt > windowStart()) {
        succeed(Math.min(nodeBytes, maxBytes), nodeLastAt)
        return
      }
      fail()
    }

    // 直链：按 Range 分段读取，每段独立校验 206，段间累计字节。段长自适应，
    // 让一个 10 秒窗口只发一到三段，而不是固定段长下的十余段重连。
    const requestSegment = () => {
      if (settled) {
        return
      }
      const now = clock.now()
      if (now >= deadlineMs) {
        settle()
        return
      }
      segmentBytes = 0
      segmentLastAt = undefined
      const start = offset
      // 段长不超过该方向剩余预算：越过预算的部分到点也是丢弃，没必要请求。
      const room = maxBytes - completedBytes
      segmentSize = Math.max(1, Math.min(nextSegmentBytes, room))
      segmentSentAt = now
      try {
        task = request({
          url: downloadUrl,
          method: 'GET',
          header: {
            // 直链认 Range 不认 `?size=`；以精确字节区间推进，不看 Content-Length。
            'range': `bytes=${start}-${start + segmentSize - 1}`,
            'accept': 'application/octet-stream',
            'accept-encoding': 'identity',
            'cache-control': 'no-cache, no-store, max-age=0',
            'pragma': 'no-cache',
            'user-agent': DOWNLOAD_USER_AGENT,
          },
          timeout: Math.max(1, deadlineMs - now),
          redirect: 'manual',
          enableCache: false,
          enableProfile: false,
          enableChunked: true,
          dataType: 'other',
          responseType: 'arraybuffer',
          success(response) {
            if (settled) {
              return
            }
            const at = clock.now()
            if (at > deadlineMs) {
              settle()
              return
            }
            // 越过文件尾时直链回 416：源已读完，用已完成段结算；首段就 416 则无读数。
            // 非 206 一律不用：200 说明 Range 未被接受，读到的是整份文件，不能按段计数。
            if (response.statusCode !== 206) {
              settleCompletedSegments()
              return
            }
            const body = response.data instanceof ArrayBuffer ? response.data : undefined
            // 宿主可能不回调分块而只在结束时给整段正文，两者取大。
            const delivered = Math.max(segmentBytes, body?.byteLength ?? 0)
            if (delivered <= 0) {
              fail()
              return
            }
            completedBytes += delivered
            segmentBytes = 0
            offset += delivered
            lastCompletedAt = segmentLastAt ?? at
            // 段完成也是字节到达的实信号：宿主不回调分块时它是唯一的一个。
            // 必须清掉在途段计数后再上报：`delivered` 已包含那些分块，否则会重复计入。
            reportProgress(at)
            if (completedBytes >= maxBytes) {
              succeed(Math.min(completedBytes, maxBytes), lastCompletedAt)
              return
            }
            // 按这一段实测速率重估下一段。
            // 流式回调可用时段长直接取上限：到点会用已收字节结算在途段，段不必在截止前跑完，
            // 若仍按「剩余时间 × 速率」估，窗口末尾会碎成若干小段、反复重连，读数随之下滑。
            // 只在宿主不回调分块时（字节仅随 `success` 到达）才必须给完成留余量。
            let share: number | undefined
            if (!streamed) {
              const spentMs = Math.max(1, at - segmentSentAt)
              const remainingMs = Math.max(1, deadlineMs - at)
              share = delivered / spentMs * remainingMs * DOWNLOAD_BUFFERED_SEGMENT_SHARE
            }
            nextSegmentBytes = share === undefined
              ? DOWNLOAD_MAX_SEGMENT_BYTES
              : Math.round(Math.max(
                  DOWNLOAD_MIN_SEGMENT_BYTES,
                  Math.min(DOWNLOAD_MAX_SEGMENT_BYTES, share),
                ))
            requestSegment()
          },
          fail: settle,
          complete() {},
        })
        transfer(true)
        task.onChunkReceived?.((chunk: { readonly data: ArrayBuffer }) => {
          if (settled) {
            return
          }
          const size = chunk.data.byteLength
          if (!Number.isSafeInteger(size) || size <= 0) {
            return
          }
          const at = clock.now()
          // 截止之后到达的分块不属于本次窗口样本。
          if (at > deadlineMs) {
            return
          }
          segmentLastAt = at
          segmentBytes += size
          streamed = true
          reportProgress(at)
          if (completedBytes + segmentBytes >= maxBytes) {
            // 到达预算即停，多到的尾字节不计入样本，也不继续消耗流量。
            succeed(maxBytes, at)
          }
        })
      }
      catch {
        fail()
      }
    }

    // 节点：按 `?size=` 分段串行下发。节点认 `size` 不认 `Range`，只能靠响应自然结束，
    // 所以「一次请求按剩余预算精确下发」会让 10 秒窗口永远等不到结束——节点按 `size` 精确生成
    // 正文，10 GB 预算的正文在窗口内跑不完，`success` 不来、`onChunkReceived` 不来，方向只能判无读数。
    // 改为逐段发：每段在窗口内跑得完，`success` 回来就累加并重估下一段。
    //
    // 这段路径不能假设 `onChunkReceived` 会回调：实测微信宿主对带 `Content-Length`、无
    // `Transfer-Encoding: chunked` 的响应不回调分块（tasks.md 5.1 的实测结论），字节只在 `success`
    // 到达。于是到点只能结算已完整返回的段，段长必须给「整段跑完」留余量。
    // 由此留下一处协议固有限制：下行低于约 8.4 Mbps（10 MiB / 10 秒）时首段跑不完，该方向没有读数。
    // `Range` 被节点忽略、无法部分读取，这是节点协议本身的边界，不在这里绕过。
    const requestNode = () => {
      if (settled) {
        return
      }
      const now = clock.now()
      if (now >= deadlineMs) {
        settle()
        return
      }
      const room = maxBytes - nodeBytes
      if (room <= 0) {
        succeed(Math.min(nodeBytes, maxBytes), nodeLastAt ?? now)
        return
      }
      // 段长钳到节点粒度：先按速率估计与剩余预算取小，再把下限抬到节点真正会下发的最小正文。
      // 剩余预算低于粒度时请求仍取粒度值：节点对更小的 `size` 也回 10 MiB，多到的字节由结算封顶。
      const size = Math.max(
        DOWNLOAD_NODE_MIN_SEGMENT_BYTES,
        Math.min(nodeNextSegmentBytes, room, DOWNLOAD_NODE_MAX_SEGMENT_BYTES),
      )
      nodeSegmentBytes = 0
      nodeSegmentSentAt = now
      try {
        task = request({
          url: `${downloadUrl}?size=${size}&r=${random()}`,
          method: 'GET',
          header: {
            'accept': 'application/octet-stream',
            'accept-encoding': 'identity',
            'cache-control': 'no-cache, no-store, max-age=0',
            'pragma': 'no-cache',
            'user-agent': DOWNLOAD_USER_AGENT,
          },
          timeout: Math.max(1, deadlineMs - now),
          redirect: 'manual',
          enableCache: false,
          enableProfile: false,
          enableChunked: true,
          dataType: 'other',
          responseType: 'arraybuffer',
          success(response) {
            if (settled) {
              return
            }
            const at = clock.now()
            if (at > deadlineMs) {
              settle()
              return
            }
            if (response.statusCode !== 200) {
              settleNodeCompleted()
              return
            }
            const body = response.data instanceof ArrayBuffer ? response.data : undefined
            // 八字节 `download` 正文是存活标记（`size` 缺失或为 0 时出现），不是吞吐样本。
            if (body && body.byteLength === 8 && ascii(body) === DOWNLOAD_MARKER) {
              settleNodeCompleted()
              return
            }
            // 宿主可能不回调分块而只在结束时给整段正文，两者取大。
            const delivered = Math.max(nodeSegmentBytes, body?.byteLength ?? 0)
            if (delivered <= 0) {
              fail()
              return
            }
            nodeBytes += delivered
            nodeSegmentBytes = 0
            nodeLastAt = at
            // 这一步是节点路径唯一的字节到达信号：该宿主对带 `Content-Length` 的响应
            // 不回调分块。同样先清在途段再上报，避免重复计入 `delivered` 已含的分块。
            reportProgress(at)
            if (nodeBytes >= maxBytes) {
              succeed(Math.min(nodeBytes, maxBytes), at)
              return
            }
            // 按本段实测速率重估下一段。只取剩余窗口的 1/3：宿主不回调分块时，
            // 到点那一刻未跑完的段会被整段丢弃，段长必须给完成留余量。
            const spentMs = Math.max(1, at - nodeSegmentSentAt)
            const remainingMs = Math.max(1, deadlineMs - at)
            const share = delivered / spentMs * remainingMs * DOWNLOAD_BUFFERED_SEGMENT_SHARE
            nodeNextSegmentBytes = Math.round(Math.max(
              DOWNLOAD_NODE_MIN_SEGMENT_BYTES,
              Math.min(DOWNLOAD_NODE_MAX_SEGMENT_BYTES, share),
            ))
            requestNode()
          },
          fail: settle,
          complete() {},
        })
        transfer(true)
        task.onChunkReceived?.((chunk: { readonly data: ArrayBuffer }) => {
          if (settled) {
            return
          }
          const size = chunk.data.byteLength
          if (!Number.isSafeInteger(size) || size <= 0) {
            return
          }
          const at = clock.now()
          if (at > deadlineMs) {
            return
          }
          nodeLastAt = at
          nodeSegmentBytes += size
          reportProgress(at)
          if (nodeBytes + nodeSegmentBytes >= maxBytes) {
            // 到达预算即停，多到的尾字节不计入样本。
            succeed(maxBytes, at)
          }
        })
      }
      catch {
        fail()
      }
    }

    // 先挂兜底定时器再发请求：同步结算时才能在同一处清掉它。
    const remaining = Math.max(0, deadlineMs - clock.now())
    cancelWatchdog = clock.schedule(remaining, settle)
    if (direct) {
      requestSegment()
    }
    else {
      requestNode()
    }

    return {
      result,
      cancel() {
        if (settled) {
          return
        }
        settled = true
        stop(true)
        transfer(false)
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
    // 上传同样按「有回执在途」上报：慢上行下单段可能跑好几拍，这段期间没有任何回执，
    // 读数只有靠这个状态才能不回落待测占位。
    const transfer = transferReporter(limits)
    const fail = () => {
      if (settled) {
        return
      }
      settled = true
      stop(true)
      transfer(false)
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
      transfer(false)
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
        transfer(true)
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
        transfer(false)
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
