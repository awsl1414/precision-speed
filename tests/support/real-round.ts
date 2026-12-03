/**
 * 真实一轮测速的取证工具（不是用例；文件名不匹配 `node --test tests/` 的测试模式）。
 *
 * 用途：在 Node 里跑与首页同一条 v1 路径 —— 真实 Hub 候选（本机 5150）、真实 speedtest.cn
 * 节点的 HTTPS 吞吐与 WSS 回显，只把宿主 API（`wx.request` / `wx.connectSocket`）换成 node:http(s)
 * 与内置 WebSocket。它打印每个阶段的开始/结束时间戳、实际截止、字节数与结束原因，用来替换
 * 「30 秒总预算被前序阶段吃光」这类推算。
 *
 * 运行：node tests/support/real-round.ts [hubOrigin] [connType]
 *
 * `EMULATE` 可选：只给前序阶段加人为延迟（连接读取、候选请求、选点的 socket 建连与回显、
 * 每次延迟采样的建连与回显），用来在真实节点上复现移动网络的慢前序。吞吐两向不加任何
 * 人为延迟，仍按真实链路测。`EMULATE={"hubMs":1900,...}`
 */
import type { Buffer } from 'node:buffer'
import type { CandidateRead, RoundCandidate, RoundClock, RoundOperation } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { SpeedTestClock } from '../../src/features/speed-test/contracts.ts'
import type { V1MeasurementAdapter } from '../../src/features/speed-test/home/v1-round.ts'
import type { MeasurementConnectSocket, MeasurementRequest, MeasurementRequestOptions, MeasurementRequestTask, MeasurementSocketTask } from '../../src/platform/wechat/measurement-adapter.ts'
import { Buffer as NodeBuffer } from 'node:buffer'
import { get as httpGet } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { createV1RoundSession } from '../../src/features/speed-test/home/v1-round.ts'
import { createCandidateSourceV1 } from '../../src/platform/speed-test/candidate-source-v1.ts'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'

const HUB_ORIGIN = process.argv[2] ?? 'http://localhost:5150'
const HUB_URL = new URL(HUB_ORIGIN)
const APP_KEY = process.env.HUB_APP_KEY ?? 'precision-speed'
const CONNECTION = (process.argv[3] ?? 'wifi') as 'wifi' | '4g' | 'unknown'

interface Emulation {
  /** 读网络类型的耗时（上限 1000 ms）。 */
  readonly connectionMs: number
  /** 候选请求的耗时（上限 2000 ms）。 */
  readonly hubMs: number
  /** 每次选点探测的墙钟耗时（共享 1200 ms 窗口，取值必须小于窗口）。 */
  readonly selectionTargetMs: number
  /** 每次正式延迟采样的墙钟耗时（单次上限 2500 ms）。 */
  readonly latencyTargetMs: number
  /**
   * 下载结算后、上传阶段起算前的主线程卡顿（同步自旋）。真机上进入新阶段要发一次
   * setData，这段卡顿吃的是整轮余量，是本轮预算被吃掉的常见来源。
   */
  readonly uploadStallMs: number
}

const EMULATE: Emulation = {
  connectionMs: 0,
  hubMs: 0,
  selectionTargetMs: 0,
  latencyTargetMs: 0,
  uploadStallMs: 0,
  ...(process.env.EMULATE ? JSON.parse(process.env.EMULATE) as Partial<Emulation> : {}),
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))
}

// 同步自旋：模拟真机上主线程被渲染或 setData 占住，定时器在这个窗口里无法触发。
function stall(ms: number) {
  if (ms <= 0) {
    return
  }
  const until = performance.now() + ms
  while (performance.now() < until) {
    // 故意占用主线程。
  }
}

const T0 = performance.now()
const mark = () => Math.round(performance.now() - T0)
function out(line: string) {
  process.stdout.write(`${line}\n`)
}
function log(scope: string, message: string) {
  out(`[${String(mark()).padStart(6)}ms] ${scope.padEnd(10)} ${message}`)
}

const clock: SpeedTestClock = {
  now: () => Date.now(),
  calendarNow: () => Date.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, Math.max(0, delayMs))
    return () => clearTimeout(timer)
  },
}

const roundClock: RoundClock = { now: clock.now, schedule: clock.schedule }

function toArrayBuffer(value: Buffer | ArrayBuffer): ArrayBuffer {
  if (value instanceof ArrayBuffer) {
    return value
  }
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer
}

// 与 `wx.request` 的行为对齐：enableChunked 时正文经 onChunkReceived 分块交付、success 里没有正文；
// 非分块时整段正文进 success.data（上传回执依赖这一点）。
const nodeRequest: MeasurementRequest = (options: MeasurementRequestOptions): MeasurementRequestTask => {
  const url = new URL(options.url)
  const headers: Record<string, string> = { ...options.header }
  const body = options.data ? NodeBuffer.from(options.data) : undefined
  if (body) {
    headers['content-length'] = String(body.byteLength)
  }
  let chunkListener: ((result: { data: ArrayBuffer }) => void) | undefined
  let settled = false
  const req = httpsRequest({
    hostname: url.hostname,
    port: url.port || 443,
    path: `${url.pathname}${url.search}`,
    method: options.method,
    headers,
    agent: false,
    timeout: options.timeout,
  }, (res) => {
    const parts: Buffer[] = []
    res.on('data', (chunk: Buffer) => {
      if (options.enableChunked) {
        chunkListener?.({ data: toArrayBuffer(chunk) })
      }
      else {
        parts.push(chunk)
      }
    })
    res.on('end', () => {
      if (settled) {
        return
      }
      settled = true
      options.success({
        statusCode: res.statusCode ?? 0,
        data: options.enableChunked ? new ArrayBuffer(0) : toArrayBuffer(NodeBuffer.concat(parts)),
        header: res.headers as unknown as Record<string, unknown>,
      })
      options.complete()
    })
    res.on('error', (error: Error) => {
      if (settled) {
        return
      }
      settled = true
      options.fail({ errMsg: `${url.pathname} ${error.message}` })
      options.complete()
    })
  })
  req.on('timeout', () => req.destroy(new Error('timeout')))
  req.on('error', (error: Error) => {
    if (settled) {
      return
    }
    settled = true
    options.fail({ errMsg: `${url.pathname} ${error.message}` })
    options.complete()
  })
  if (body) {
    req.write(body)
  }
  req.end()
  return {
    abort() {
      try {
        req.destroy()
      }
      catch {
        // 重复中止不影响已封存的结果。
      }
    },
    onChunkReceived(listener) {
      chunkListener = listener
    },
    offChunkReceived() {
      chunkListener = undefined
    },
  }
}

const nodeConnectSocket: MeasurementConnectSocket = (options): MeasurementSocketTask => {
  const socket = new WebSocket(options.url)
  socket.binaryType = 'arraybuffer'
  let closed = false
  let openListener: (() => void) | undefined
  let messageListener: ((result: { data: string | ArrayBuffer }) => void) | undefined
  let closeListener: ((result: { code: number, reason: string }) => void) | undefined
  let errorListener: ((error: unknown) => void) | undefined
  socket.addEventListener('open', () => openListener?.())
  socket.addEventListener('message', (event) => {
    const data = typeof event.data === 'string' ? event.data : toArrayBuffer(event.data as ArrayBuffer)
    messageListener?.({ data })
  })
  socket.addEventListener('close', (event) => {
    closed = true
    closeListener?.({ code: event.code, reason: event.reason })
  })
  socket.addEventListener('error', (event) => {
    errorListener?.(event)
  })
  return {
    onOpen(listener) {
      openListener = listener
    },
    onMessage(listener) {
      messageListener = listener
    },
    onClose(listener) {
      closeListener = listener
    },
    onError(listener) {
      errorListener = listener
    },
    send(input) {
      if (!closed) {
        socket.send(input.data)
      }
    },
    close(input) {
      if (closed) {
        return
      }
      closed = true
      try {
        socket.close(input?.code ?? 1000)
      }
      catch {
        // 已释放或半开连接再次关闭不影响已封存的结果。
      }
    },
  }
}

// 只访问本脚本显式接受的那个 Hub origin：取证工具不做通用代理，目标主机必须是命令行参数的 origin。
function fetchHub(url: string, deadlineMs: number): Promise<{ status: number, body: ArrayBuffer, headers: Record<string, unknown> }> {
  const target = new URL(url)
  if (target.origin !== HUB_URL.origin) {
    return Promise.reject(new Error(`hub origin not allowed: ${target.origin}`))
  }
  return new Promise((resolve, reject) => {
    const send = target.protocol === 'https:' ? httpsRequest : httpGet
    const request = send({
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { 'accept': 'application/json', 'accept-encoding': 'identity', 'cache-control': 'no-cache, no-store, max-age=0' },
      agent: false,
      timeout: Math.max(1, deadlineMs - Date.now()),
    }, (res) => {
      const parts: Buffer[] = []
      res.on('data', (chunk: Buffer) => parts.push(chunk))
      res.on('end', () => resolve({
        status: res.statusCode ?? 0,
        body: toArrayBuffer(NodeBuffer.concat(parts)),
        headers: res.headers as unknown as Record<string, unknown>,
      }))
      res.on('error', error => reject(error))
    }) as ReturnType<typeof httpGet>
    request.on('timeout', () => request.destroy(new Error('hub timeout')))
    request.on('error', error => reject(error))
  })
}

// 所有截止都是 Date.now() 的绝对毫秒；这里统一相对「本轮装配时刻」换算，避免和
// `performance.now()` 的进程内时间轴混用（两者原点不同，混算出来的数没有意义）。
const startedAtMs = Date.now()
const rel = (at: number) => Math.round(at - startedAtMs)

const candidateSource = createCandidateSourceV1({
  clock: roundClock,
  appKey: APP_KEY,
  requestLimitMs: 2_000,
  isSupportedAdapter: id => id === 'speedtest-cn-v3',
  request: ({ deadlineMs }) => {
    const url = `${HUB_ORIGIN}/api/v1/apps/${APP_KEY}/precision-speed/speed-tests/candidates?use_ip_hint=false`
    log('candidates', `GET ${url}`)
    return {
      result: delay(EMULATE.hubMs).then(() => fetchHub(url, deadlineMs)).then((value) => {
        log('candidates', `reply status=${value.status} bytes=${value.body.byteLength}`)
        return value
      }),
      cancel() {},
    }
  },
})

interface DirectionStat {
  readonly direction: 'download' | 'upload'
  readonly bytes: number
  readonly elapsedMs: number
  readonly limited: boolean
  readonly wallMs: number
  readonly maxBytes: number
  readonly windowMs: number
}

const measurements: DirectionStat[] = []

const realAdapter = createWechatMeasurementAdapter({ clock, request: nodeRequest, connectSocket: nodeConnectSocket })

// 记录每个方向拿到的实际窗口：这是本次修复的核心证据（limits 由 candidate-measurement 指派）。
const adapter: V1MeasurementAdapter = {
  ...realAdapter,
  control(input) {
    const started = Date.now()
    const target = input.purpose === 'selection' ? EMULATE.selectionTargetMs : EMULATE.latencyTargetMs
    const operation = realAdapter.control(input)
    // 慢网络下的一次往返（建连 + 回显）在墙钟上会占掉接近该阶段上限的时间。这里把每次探测
    // 钳到 target 之后才落地，确定性复现「前序阶段用掉自身预算」的情形，不依赖 TLS 抖动的偶然值。
    const settled = operation.result.then(async (reading) => {
      const wait = started + target - Date.now()
      if (wait > 0) {
        await delay(wait)
      }
      return reading
    })
    return {
      result: settled.then(
        (reading) => {
          log('control', `${input.purpose} ok elapsed=${reading.elapsedMs}ms wall=${Date.now() - started}ms`)
          return reading
        },
        (error: unknown) => {
          log('control', `${input.purpose} failed wall=${Date.now() - started}ms ${String(error)}`)
          throw error
        },
      ),
      cancel: operation.cancel,
    }
  },
  open(candidate, identity, limits) {
    log('adapter', `open deadline=+${rel(limits.deadlineMs)}ms maxBytes=${limits.maxBytes}`)
    const connection = realAdapter.open(candidate, identity, limits)
    const wrap = (direction: 'download' | 'upload') => (directionLimits: typeof limits) => {
      const windowMs = directionLimits.deadlineMs - Date.now()
      log('adapter', `${direction} start window=${windowMs}ms deadline=+${rel(directionLimits.deadlineMs)}ms maxBytes=${directionLimits.maxBytes}`)
      let receipts = 0
      const observed = {
        ...directionLimits,
        // 上传的每个回执一段就是一段；打印累计字节与已用耗时，用来判断 8 MiB 分段在慢上行下
        // 能不能在窗口内完成至少一段。
        onProgress: (bytes: number, elapsedMs: number) => {
          receipts++
          if (direction === 'upload') {
            log('upload', `receipt #${receipts} bytes=${bytes} elapsedMs=${elapsedMs} remainingMs=${directionLimits.deadlineMs - Date.now()}`)
          }
          directionLimits.onProgress?.(bytes, elapsedMs)
        },
      }
      const phaseStart = Date.now()
      const operation = connection[direction](observed)
      const observe = (value: unknown) => {
        // 下载事实落地到上传阶段起算之间的这段卡顿才是真机上的形态：进入新阶段要发一次
        // setData，卡顿吃的是整轮余量，不是上传自己的窗口。
        if (direction === 'download') {
          stall(EMULATE.uploadStallMs)
        }
        const record = value as { elapsedMs?: number, effectiveBytes?: number, serverReceivedBytes?: number }
        const bytes = direction === 'download' ? record?.effectiveBytes : record?.serverReceivedBytes
        if (typeof bytes === 'number' && typeof record.elapsedMs === 'number') {
          const limited = bytes === directionLimits.maxBytes
          measurements.push({ direction, bytes, elapsedMs: record.elapsedMs, limited, wallMs: Date.now() - phaseStart, maxBytes: directionLimits.maxBytes, windowMs })
          log('adapter', `${direction} settled bytes=${bytes} elapsedMs=${record.elapsedMs} wallMs=${Date.now() - phaseStart} limited=${limited}`)
        }
        return value
      }
      return {
        result: operation.result.then(observe, (error: unknown) => {
          log('adapter', `${direction} rejected wallMs=${Date.now() - phaseStart} ${String(error)}`)
          throw error
        }),
        cancel: operation.cancel,
      }
    }
    return { download: wrap('download'), upload: wrap('upload'), close: connection.close }
  },
}

const session = createV1RoundSession({
  clock,
  createRoundId: () => `real-round-${Date.now()}`,
  readConnection: async (): Promise<'wifi' | '4g' | 'unknown'> => {
    const started = mark()
    await delay(EMULATE.connectionMs)
    log('connection', `resolved ${CONNECTION} in ${mark() - started}ms`)
    return CONNECTION
  },
  subscribeConnection: () => () => {},
  readIpHintConsent: () => false,
  readCandidates: (input): RoundOperation<CandidateRead> => {
    const operation = candidateSource(input)
    log('candidates', 'request issued')
    return {
      result: operation.result.then((read: CandidateRead) => {
        if (read.kind === 'ready') {
          log('candidates', `ready batch deadline=+${rel(read.batch.deadlineMs)}ms (round budget ${read.batch.deadlineMs - startedAtMs}ms) candidates=${read.batch.candidates.length}`)
        }
        else {
          log('candidates', `read=${read.kind}`)
        }
        return read
      }),
      cancel: operation.cancel,
    }
  },
  adapterFor: id => id === 'speedtest-cn-v3' ? adapter : undefined,
})

const phaseLog: string[] = []
let lastPhase = ''
session.subscribe((state) => {
  if (state.status === 'running') {
    const label = state.phase + (state.checkingConnection ? '(checking)' : '') + (state.waitingForCandidates ? '(waiting)' : '')
    if (label !== lastPhase) {
      lastPhase = label
      phaseLog.push(`${label}@${mark()}ms`)
      log('phase', `enter ${label} reading=${state.reading ?? 'null'}`)
    }
    else if (state.reading !== null && state.phase === 'latency') {
      log('phase', `latency sample=${state.reading.toFixed(1)}ms`)
    }
    return
  }
  log('phase', `state=${state.status}${'reason' in state ? ` reason=${String(state.reason)}` : ''} completed=${JSON.stringify('completed' in state ? state.completed : undefined)}`)
})

async function main() {
  const handle = session.startRound()
  if (!handle) {
    out('no handle')
    return
  }
  const outcome = await handle.result
  const completion = await handle.completion
  out('\n=== RESULT ===')
  out(`phases: ${phaseLog.join(' → ')}`)
  out(`outcome: ${JSON.stringify(outcome, null, 2)}`)
  out(`completion: ${JSON.stringify(completion, null, 2)}`)
  out(`direction measurements: ${JSON.stringify(measurements, null, 2)}`)
  out(`wall total: ${mark()}ms`)
}

void main()

// 只是为了让类型导入不因「未被值使用」而报错：候选形状由 readCandidates 的实际返回值约束。
export type { RoundCandidate }
