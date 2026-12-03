import type { MeasurementConnection, PhaseLimits, RoundIdentity } from '../../features/speed-test/candidate-measurement.ts'
import type { RoundCandidate, RoundClock, RoundOperation } from '../../features/speed-test/candidate-round-contract.ts'
import type { CandidateControlReading, V1MeasurementAdapter } from '../../features/speed-test/home/v1-round.ts'

// speedtest.cn 的 ver=2 节点：延迟走 wss /ws 的文本回显，吞吐分别走同主机同端口的
// HTTPS /download 与 /upload。协议来自 T5 实测报告，节点不接受仅有 WebSocket 的吞吐，
// 也不接受把 /download 的无 size 8 字节存活标记当样本。
export const SPEEDTEST_CN_V2_ADAPTER_ID = 'speedtest-cn-v2'

// 上报口径令牌。Hub 用 `(nodeId, methodId)` 给比较与榜单分组，`methodId` 必须是 1–128 位的
// `[A-Za-z0-9._-]` 版本令牌；这份装配只有一种采集实现，Hub 也用同一个标识发布候选，
// 因此这里的值取该实现的适配标识。换采集实现时本常量与 `SPEEDTEST_CN_V2_ADAPTER_ID` 必须同步改，
// 否则新旧口径的成绩会被归到同一组。
export const SPEEDTEST_CN_V2_METHOD_ID = SPEEDTEST_CN_V2_ADAPTER_ID

const SOCKET_PATH = '/ws'
const DOWNLOAD_PATH = '/download'
const UPLOAD_PATH = '/upload'
// 服务端把小于 10 MiB 的下载请求抬到 10 MiB，且只按 Content-Length 回传；
// 有效字节仍以客户端实际读到为准，因此这里只做请求参数，不做长度断言。
const DOWNLOAD_MIN_BYTES = 10 * 1024 * 1024
// 上传按段发送的定长字节数。wx.request 没有上传进度回调，只能逐段拿回执累加；
// 段大小独立成常量并可由调用方注入，便于测试用小段验证内存与回执语义。
const UPLOAD_SEGMENT_BYTES = 8 * 1024 * 1024
const DOWNLOAD_MARKER = 'download'
const RECEIPT = /^upload size:(\d+)$/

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
  // 防缓存参数只用于让节点不去命中入口缓存，不参与任何事实。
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
// 适配器再按状态码判失败，保证吞吐数据不会来自被改写的目标。
// T5 实测要求三条端点同主机、同端口、各固定路径；少一项就无从证明样本来自声明节点。
function hasSameAuthority(candidate: RoundCandidate): boolean {
  const { socket, download, upload } = candidate
  if (!download || !upload) {
    return false
  }
  return socket.hostname === download.hostname && socket.hostname === upload.hostname
    && socket.effectivePort === download.effectivePort && socket.effectivePort === upload.effectivePort
    && pathOf(socket.url) === SOCKET_PATH && pathOf(download.url) === DOWNLOAD_PATH && pathOf(upload.url) === UPLOAD_PATH
}

// 端点指纹只用于把同一轮的事实绑定到同一组宿主地址，不承载任何凭据或服务器认可。
// 这里用两路 32 位 FNV-1a 拼成 16 位十六进制，避免在小程序宿主假定存在 crypto 或大整数。
function fingerprint(candidate: RoundCandidate): string {
  const parts = [SPEEDTEST_CN_V2_ADAPTER_ID, candidate.socket.url, candidate.download?.url ?? '', candidate.upload?.url ?? '']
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

  function download(candidate: RoundCandidate, identity: RoundIdentity, limits: PhaseLimits): RoundOperation<unknown> {
    const { deadlineMs, maxBytes } = limits
    const endpoint = candidate.download
    if (!endpoint || !Number.isSafeInteger(maxBytes) || maxBytes <= 0 || deadlineMs <= clock.now()) {
      return rejected('download unavailable')
    }
    // size 请求不小于服务端最小值只会被抬高，实际结束仍由客户端上限或截止决定。
    const url = `${endpoint.url}?size=${Math.max(maxBytes, DOWNLOAD_MIN_BYTES)}&r=${random()}`
    const startedAt = clock.now()
    let task: MeasurementRequestTask | undefined
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let received = 0
    let firstChunkAt: number | undefined
    let lastChunkAt: number | undefined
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
      reject(new Error('download failed'))
    }
    const succeed = (bytes: number, finishedAt: number) => {
      if (settled) {
        return
      }
      // 字节从首块到达算起，与本轮候选层的 elapsedMs 口径一致（以阶段计划起点的外层再核一次截止）。
      const from = firstChunkAt ?? startedAt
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
    // 到点结算：时间窗里已经收到的字节就是本次方向的有效样本，不能因为没达到字节上限而丢掉。
    // 用末块到达时间作 finishedAt，避免定时器晚触发把样本挤到窗口外。
    const settleAtDeadline = () => {
      if (settled) {
        return
      }
      if (received > 0 && firstChunkAt !== undefined && lastChunkAt !== undefined && lastChunkAt > firstChunkAt) {
        succeed(received, lastChunkAt)
        return
      }
      // 窗口内一个字节都没收到（或只在一个时刻收到）才判无读数。
      fail()
    }

    const onChunk = (chunk: { readonly data: ArrayBuffer }) => {
      if (settled) {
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
      firstChunkAt ??= at
      lastChunkAt = at
      received += size
      // 实时读数复用最终结算的起点（首块到达）与累计字节，只做展示、不回写样本：
      // 首块到达时耗时还是 0，换算不出速率，从第二块起才有可展示的值。
      if (firstChunkAt !== undefined && at > firstChunkAt) {
        limits.onProgress?.(received, at - firstChunkAt)
      }
      if (received >= maxBytes) {
        // 到达预算即停，多到的尾字节不计入样本，也不继续消耗流量。
        succeed(maxBytes, at)
      }
    }

    // 先挂兜底定时器再发请求：同步结算时才能在同一处清掉它。
    const remaining = Math.max(0, deadlineMs - clock.now())
    cancelWatchdog = clock.schedule(remaining, settleAtDeadline)

    try {
      task = request({
        url,
        method: 'GET',
        header: {
          'accept': 'application/octet-stream',
          'accept-encoding': 'identity',
          'cache-control': 'no-cache, no-store, max-age=0',
          'pragma': 'no-cache',
        },
        timeout: Math.max(1, deadlineMs - startedAt),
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
          // 成功回调里的正文是宿主实际交付给客户端的字节，优先于分块累计；
          // 只有宿主没给正文时才退回分块累计，两者都不信 Content-Length。
          const body = response.data instanceof ArrayBuffer ? response.data : undefined
          if (response.statusCode !== 200) {
            fail()
            return
          }
          if (body && body.byteLength === 8 && ascii(body) === DOWNLOAD_MARKER) {
            fail()
            return
          }
          const at = clock.now()
          // 宿主在窗口之后才报告结束：仍按窗口内已收字节结算，不用超出窗口的耗时。
          if (at > deadlineMs) {
            settleAtDeadline()
            return
          }
          succeed(body && body.byteLength > 0 ? body.byteLength : received, at)
        },
        fail,
        complete() {},
      })
      task.onChunkReceived?.(onChunk)
    }
    catch {
      fail()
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
    const segmentBytes = Math.max(1, Math.min(
      typeof injected === 'number' && Number.isSafeInteger(injected) && injected > 0 ? injected : UPLOAD_SEGMENT_BYTES,
      maxBytes,
    ))
    const scratch = new Uint8Array(segmentBytes)
    const url = `${endpoint.url}?r=${random()}`
    const startedAt = clock.now()
    let task: MeasurementRequestTask | undefined
    let cancelWatchdog: (() => void) | undefined
    let settled = false
    let confirmed = 0
    let firstReceiptAt: number | undefined
    let lastReceiptAt = startedAt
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
      // 只有最后一段可能短于缓冲区，这时才切出一份定长正文；其余段直接复用同一 ArrayBuffer。
      const body = size === scratch.byteLength ? scratch.buffer : scratch.buffer.slice(0, size)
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
      return candidate.adapterId === SPEEDTEST_CN_V2_ADAPTER_ID && candidate.control.kind === 'socket'
        && hasSameAuthority(candidate)
        ? fingerprint(candidate)
        : undefined
    },
    control,
    open(candidate, identity): MeasurementConnection {
      // 任一方向缺端点即整条候选不具备吞吐能力：只测到一侧会造成下载有事实、上传靠猜，
      // 因此两条方向都直接失败，不发出任何节点请求。
      if (!candidate.download || !candidate.upload || !hasSameAuthority(candidate)) {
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
        download: limits => track(download(candidate, identity, limits)),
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
