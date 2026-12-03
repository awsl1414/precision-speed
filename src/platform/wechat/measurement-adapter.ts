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
// 下行两源协议不同，请求形状不共用：
// - 镜像（TUNA）认 `Range` 不认 `size`，按固定段长逐段 `206` 读取，段间累计字节；
// - 节点 `/download` 认 `size` 不认 `Range`，用一次请求按剩余预算精确下发。
// 两源都是单连接：实测镜像单连接 335 Mbps、节点 354 Mbps，均已打满线路，四连接聚合速率不变，
// 只会把流量放大四倍。
// 段长取 32 MiB：实测 335 Mbps 下单段约 0.8 秒完成，10 秒窗口能完成十余段，既及时累计读数，
// 又不会因段太多放大请求开销。
const DOWNLOAD_SEGMENT_BYTES = 32 * 1024 * 1024
// 节点 `/download` 的最小下发粒度（实测 10 MiB）。剩余预算低于它时节点只回八字节存活标记，
// 这一轮下行因此没有读数——默认预算（10 GB）远高于该粒度，只有测试或极小预算会触及。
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
// 下载请求的 User-Agent。TUNA 镜像对没有 UA 的请求直接回 403（实测：无 UA → 403，任意 UA → 200），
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
  // 防缓存参数只用于节点：给 `/download?size=N` 加一个随机 `r`，避开节点入口缓存；镜像走 Range，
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
    // 协议按响应级 `download.source` 分派：只有节点认自己的 `?size=`，其余来源（`tuna`、`apple`
    // 这类镜像类 CDN）一致走 Range 分段。来源取值已由 DTO 白名单收口，未知值到不了这里；
    // 将来若要新增一种另写协议的来源，必须在此显式列出，否则它会默认落进镜像路径。
    const mirror = endpoint.source !== 'node'
    let task: MeasurementRequestTask | undefined
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let resolve!: (value: unknown) => void
    let reject!: (reason: unknown) => void
    const result = new Promise<unknown>((onSuccess, onFailure) => {
      resolve = onSuccess
      reject = onFailure
    })

    // 镜像按段累计：`completedBytes` 是已通过 206 校验的完整段，`segmentBytes` 是当前在途段。
    // 在途段的字节来自真实传输，计入样本；只有服务端明确回非 206 时才丢弃它（那是错误正文）。
    let completedBytes = 0
    let segmentBytes = 0
    let segmentLastAt: number | undefined
    let offset = 0
    let firstAt: number | undefined
    let lastCompletedAt: number | undefined
    // 节点是单次请求：分块即样本，直到到点或用完预算。
    let nodeBytes = 0
    let nodeLastAt: number | undefined

    const windowStart = (): number => firstAt ?? startedAt
    // 结算字节按方向预算封顶：多到的尾字节不计入样本。
    const received = (): number => Math.min(mirror ? completedBytes + segmentBytes : nodeBytes, maxBytes)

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
      reject(new Error('download failed'))
    }
    // 字节从首块到达算起，与本轮候选层的 elapsedMs 口径一致（外层还会再核一次截止）。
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
      resolve(fact(identity, 'download', { effectiveBytes: bytes, elapsedMs }))
    }
    // 到点或传输中断：用已收字节结算（镜像含在途段），要有正字节和正耗时才算读数。
    const settle = () => {
      if (settled) {
        return
      }
      const bytes = received()
      const to = mirror ? (segmentLastAt ?? lastCompletedAt) : nodeLastAt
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

    // 镜像：按 Range 逐段请求，每段独立校验 206，段间累计字节。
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
      try {
        task = request({
          url: endpoint.url,
          method: 'GET',
          header: {
            // 镜像认 Range 不认 `?size=`；以精确字节区间推进，不看 Content-Length。
            'range': `bytes=${start}-${start + DOWNLOAD_SEGMENT_BYTES - 1}`,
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
            // 越过文件尾时镜像回 416：源已读完，用已完成段结算；首段就 416 则无读数。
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
            if (completedBytes >= maxBytes) {
              succeed(Math.min(completedBytes, maxBytes), lastCompletedAt)
              return
            }
            requestSegment()
          },
          fail: settle,
          complete() {},
        })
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
          firstAt ??= at
          segmentLastAt = at
          segmentBytes += size
          const from = windowStart()
          if (at > from) {
            limits.onProgress?.(received(), at - from)
          }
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

    // 节点：一次请求按剩余预算精确下发。节点认 `size` 不认 `Range`，且最小粒度 10 MiB，
    // 分段读无法表达小于 10 MiB 的余量，所以单请求 `size=剩余预算` 是它唯一的精确口径。
    const requestNode = () => {
      const now = clock.now()
      try {
        task = request({
          url: `${endpoint.url}?size=${maxBytes}&r=${random()}`,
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
              fail()
              return
            }
            const body = response.data instanceof ArrayBuffer ? response.data : undefined
            // 八字节 `download` 正文是存活标记（预算低于节点最小粒度时出现），不是吞吐样本。
            if (body && body.byteLength === 8 && ascii(body) === DOWNLOAD_MARKER) {
              fail()
              return
            }
            // 宿主可能不回调分块而只在结束时给整段正文，两者取大。
            if (body && body.byteLength > nodeBytes) {
              nodeBytes = body.byteLength
            }
            if (nodeBytes <= 0) {
              fail()
              return
            }
            succeed(Math.min(nodeBytes, maxBytes), nodeLastAt ?? at)
          },
          fail: settle,
          complete() {},
        })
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
          firstAt ??= at
          nodeLastAt = at
          nodeBytes += size
          const from = windowStart()
          if (at > from) {
            limits.onProgress?.(received(), at - from)
          }
          if (nodeBytes >= maxBytes) {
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
    if (mirror) {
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
