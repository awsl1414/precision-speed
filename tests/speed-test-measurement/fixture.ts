import type { CandidateDownload, DownloadSource, RoundCandidate, RoundClock, RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type {
  MeasurementConnectSocket,
  MeasurementConnectSocketOptions,
  MeasurementRequest,
  MeasurementRequestOptions,
  MeasurementRequestTask,
  MeasurementSocketTask,
} from '../../src/platform/wechat/measurement-adapter.ts'

// 与 Hub 投影一致的候选形状：候选只声明 wss 与 HTTPS 上传端点，两者同主机同端口。
// 下行地址的归属由 `download.source` 决定：直链在批次级，节点在每条候选上。
export const HOST = 'node-a.example.invalid'
export const PORT = 51090
// 下载源故意放在另一台主机：直链与节点不是同一台机器，同源检查不能覆盖它。
export const DIRECT = 'https://direct.example.invalid/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso'
// 节点自己的 `/download`：与 socket 同主机同端口，认 `?size=` 不认 Range。
export const NODE_DOWNLOAD = `https://${HOST}:${PORT}/download`

export function downloadSource(overrides: Partial<DownloadSource> = {}): DownloadSource {
  return {
    url: DIRECT,
    hostname: 'direct.example.invalid',
    explicitPort: null,
    effectivePort: 443,
    source: 'direct',
    ...overrides,
  }
}

/** 节点模式没有批次级地址，只有来源标签。 */
export function nodeBatchSource(): DownloadSource {
  return { source: 'node' }
}

/** 节点模式下一条候选自己的下行地址。 */
export function candidateDownload(): CandidateDownload {
  return {
    url: NODE_DOWNLOAD,
    hostname: HOST,
    explicitPort: PORT,
    effectivePort: PORT,
    source: 'node',
  }
}

export function candidate(overrides: Partial<RoundCandidate> = {}): RoundCandidate {
  const endpoint = (scheme: 'wss' | 'https', path: string) => ({
    url: `${scheme}://${HOST}:${PORT}${path}`,
    hostname: HOST,
    explicitPort: PORT,
    effectivePort: PORT,
  })
  return {
    id: 'fixture-site-a',
    label: '合成站 A',
    operator: null,
    province: null,
    city: null,
    adapterId: 'speedtest-cn-v3',
    socket: endpoint('wss', '/ws'),
    control: { kind: 'socket' },
    upload: endpoint('https', '/upload'),
    budget: {
      selectionMaxMs: 1200,
      selectionMaxRequests: 1,
      downloadMaxMs: 6000,
      uploadMaxMs: 6000,
      downloadMaxBytes: 65536,
      uploadMaxBytes: 65536,
      totalMaxBytes: 131072,
    },
    ...overrides,
  }
}

export const identity: RoundIdentity = Object.freeze({
  snapshotVersion: 'fixture-release-1',
  endpointFingerprint: 'fixture-fingerprint',
  measurementRound: 'round-1',
  download: Object.freeze(downloadSource()),
})

export function fakeClock(start = 1000) {
  let now = start
  let sequence = 0
  const timers = new Map<number, { at: number, fire: () => void }>()
  return {
    now: () => now,
    schedule(delay: number, fire: () => void) {
      const id = ++sequence
      timers.set(id, { at: now + delay, fire })
      return () => {
        timers.delete(id)
      }
    },
    advance(ms: number) {
      now += ms
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id)
          timer.fire()
        }
      }
    },
    pending: () => timers.size,
  } satisfies RoundClock & { advance: (ms: number) => void, pending: () => number }
}

export interface RequestCall {
  readonly options: MeasurementRequestOptions
  aborted: number
  readonly listeners: ((result: { readonly data: ArrayBuffer }) => void)[]
}

// `chunked: false` 模拟实测到的宿主行为：对带 `Content-Length`、无 `Transfer-Encoding: chunked`
// 的响应不注册 `onChunkReceived`，字节只在 `success` 交付。用它证明下行结算不依赖分块回调。
export function fakeRequester(options: { readonly chunked?: boolean } = {}) {
  const calls: RequestCall[] = []
  const chunked = options.chunked !== false
  const request: MeasurementRequest = (requestOptions) => {
    const call: RequestCall = { options: requestOptions, aborted: 0, listeners: [] }
    calls.push(call)
    const task: MeasurementRequestTask = {
      abort() {
        call.aborted++
      },
      ...chunked
        ? {
            onChunkReceived(listener) {
              call.listeners.push(listener)
            },
            offChunkReceived(listener) {
              if (!listener) {
                call.listeners.length = 0
                return
              }
              const index = call.listeners.indexOf(listener)
              if (index >= 0) {
                call.listeners.splice(index, 1)
              }
            },
          }
        : {},
    }
    return task
  }
  return {
    request,
    calls,
    chunk(index: number, data: ArrayBuffer) {
      for (const listener of calls[index]?.listeners ?? []) {
        listener({ data })
      }
    },
  }
}

export interface SocketCall {
  readonly options: MeasurementConnectSocketOptions
  closed: number
  readonly sent: string[]
  readonly messages: ((result: { readonly data: string | ArrayBuffer }) => void)[]
  readonly closes: ((result: { readonly code: number, readonly reason: string }) => void)[]
  readonly errors: ((error: unknown) => void)[]
  onopen?: () => void
}

export function fakeConnectSocket() {
  const calls: SocketCall[] = []
  const connectSocket: MeasurementConnectSocket = (options) => {
    const call: SocketCall = { options, closed: 0, sent: [], messages: [], closes: [], errors: [] }
    calls.push(call)
    const task: MeasurementSocketTask = {
      onOpen(listener) {
        call.onopen = listener
      },
      onMessage(listener) {
        call.messages.push(listener)
      },
      onClose(listener) {
        call.closes.push(listener)
      },
      onError(listener) {
        call.errors.push(listener)
      },
      send({ data }) {
        call.sent.push(data)
      },
      close() {
        call.closed++
      },
    }
    return task
  }
  return {
    connectSocket,
    calls,
    open(index: number) {
      calls[index]?.onopen?.()
    },
    message(index: number, data: string | ArrayBuffer) {
      for (const listener of calls[index]?.messages ?? []) {
        listener({ data })
      }
    },
    closeEvent(index: number, code = 1006) {
      for (const listener of calls[index]?.closes ?? []) {
        listener({ code, reason: '' })
      }
    },
    errorEvent(index: number) {
      for (const listener of calls[index]?.errors ?? []) {
        listener(new Error('socket error'))
      }
    },
  }
}

export function ascii(text: string): ArrayBuffer {
  const bytes = new Uint8Array(text.length)
  for (let index = 0; index < text.length; index++) {
    bytes[index] = text.charCodeAt(index)
  }
  return bytes.buffer
}

export function zeros(bytes: number): ArrayBuffer {
  return new ArrayBuffer(bytes)
}
