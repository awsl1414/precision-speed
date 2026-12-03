import type { WechatRequest } from './request.ts'
import { readHostPlatform, redirectOptionForHost, requestWechat } from './request.ts'

// Hub 的所有原生传输都在这里收口：精确目标、禁跳转、无凭据、限体、有界取消。
// 开发者工具在 redirect: 'manual' 时于发送后才追加 _wx_redirect=manual，发送前剥离挡不住；
// Hub 拒绝未声明的查询键且不开特例，所以 DevTools 下不发该选项（见 redirectOptionForHost）。
// 不能把真机也改成 follow，否则目标会脱离精确 origin。
const TOOL_REDIRECT_KEY = /[?&]_wx_redirect=manual(?=&|$)/
// Hub 的 REQUEST_TIMEOUT_MS 是 30000ms。客户端预算必须严格大于它，否则服务端的
// 408/503 还没回来就被本地超时截断，丢掉的正是要排查的服务端原因。留 1s 余量取
// 31000ms；Hub 侧改天花板时这里要同步改。
const DEFAULT_TIMEOUT_MS = 31_000

function stripToolParam(url: string): string {
  if (!url.includes('_wx_redirect')) {
    return url
  }
  const stripped = url.replace(TOOL_REDIRECT_KEY, '')
  return stripped.includes('?') ? stripped : stripped.replace(/\?$/, '')
}

export interface HubExchangeHeaders {
  readonly statusCode?: number
  readonly header: Readonly<Record<string, unknown>>
}

export interface HubExchangeInput {
  readonly url: string
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly header: Readonly<Record<string, string>>
  readonly body?: ArrayBuffer
  readonly timeoutMs?: number
  readonly maxResponseBytes: number
}

export interface HubExchangeResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: ArrayBuffer
}

export interface HubExchange {
  readonly result: Promise<HubExchangeResponse>
  readonly cancel: () => void
}

export interface HubExchangeDependencies {
  /** 注入点便于离线测试；生产使用 requestWechat。 */
  readonly request?: WechatRequest
  /** 注入点便于离线测试；生产按宿主是否 DevTools 决定 redirect。 */
  readonly readPlatform?: () => string | undefined
}

function readResponseHeaders(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return
  }
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      headers[name] = value
    }
  }
  return headers
}

export function exchangeWechat(input: HubExchangeInput, dependencies: HubExchangeDependencies = {}): HubExchange {
  const { request = requestWechat, readPlatform = readHostPlatform } = dependencies
  const url = stripToolParam(input.url)
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let task: ReturnType<WechatRequest> | undefined
  let settled = false
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let resolve!: (value: HubExchangeResponse) => void
  let reject!: (reason: unknown) => void
  const result = new Promise<HubExchangeResponse>((onSuccess, onFailure) => {
    resolve = onSuccess
    reject = onFailure
  })

  function settle() {
    if (settled) {
      return false
    }
    settled = true
    if (watchdog !== undefined) {
      clearTimeout(watchdog)
      watchdog = undefined
    }
    return true
  }

  try {
    task = request({
      url,
      method: input.method,
      header: input.header,
      ...(input.body ? { data: input.body } : {}),
      timeout: timeoutMs,
      ...redirectOptionForHost(readPlatform()),
      enableCache: false,
      enableProfile: false,
      dataType: 'other',
      responseType: 'arraybuffer',
      success(response) {
        if (!settle()) {
          return
        }
        const data = response.data
        const headers = readResponseHeaders(response.header)
        if (!(data instanceof ArrayBuffer) || !headers
          || data.byteLength > input.maxResponseBytes) {
          reject(new Error('Hub response rejected'))
          return
        }
        resolve({ status: response.statusCode, headers, body: data })
      },
      fail(error) {
        if (settle()) {
          reject(new Error(error.errMsg))
        }
      },
      complete() {},
    })
  }
  catch (reason) {
    settle()
    reject(reason)
    return { result, cancel() {} }
  }

  // 宿主 timeout 不一定覆盖整个截止；到点仍未回调时主动中止，避免页面停在加载态。
  const remaining = Math.max(0, timeoutMs)
  const timer = setTimeout(() => {
    if (!settle()) {
      return
    }
    try {
      task?.abort()
    }
    catch {
      // 宿主拒绝重复中止时不影响已封存结果。
    }
    reject(new Error('Hub request timed out'))
  }, remaining)
  watchdog = timer

  return {
    result,
    cancel() {
      if (!settle()) {
        return
      }
      try {
        task?.abort()
      }
      catch {
        // 同上。
      }
      reject(new Error('Hub request cancelled'))
    },
  }
}

function isContinuation(byte: number): boolean {
  return byte >= 0x80 && byte <= 0xBF
}

/** 严格 UTF-8 解码；坏序列、超长编码和代理区码点一律视为协议异常。 */
export function decodeUtf8(bytes: Uint8Array): string {
  let text = ''
  let index = 0
  while (index < bytes.length) {
    const first = bytes[index++]!
    if (first < 0x80) {
      text += String.fromCharCode(first)
      continue
    }
    let code: number
    let needed: number
    if (first >= 0xC2 && first <= 0xDF) {
      code = first & 0x1F
      needed = 1
    }
    else if (first >= 0xE0 && first <= 0xEF) {
      code = first & 0x0F
      needed = 2
    }
    else if (first >= 0xF0 && first <= 0xF4) {
      code = first & 0x07
      needed = 3
    }
    else {
      throw new Error('invalid utf-8 lead byte')
    }
    if (index + needed > bytes.length) {
      throw new Error('truncated utf-8 sequence')
    }
    for (let offset = 0; offset < needed; offset++) {
      const next = bytes[index++]!
      if (!isContinuation(next)) {
        throw new Error('invalid utf-8 continuation')
      }
      code = (code << 6) | (next & 0x3F)
    }
    if ((needed === 2 && code < 0x800)
      || (needed === 3 && (code < 0x10000 || code > 0x10FFFF))
      || (code >= 0xD800 && code <= 0xDFFF)) {
      throw new Error('non-canonical utf-8 sequence')
    }
    if (code < 0x10000) {
      text += String.fromCharCode(code)
    }
    else {
      const value = code - 0x10000
      text += String.fromCharCode(0xD800 + (value >> 10), 0xDC00 + (value & 0x3FF))
    }
  }
  return text
}

/** 把手写 JSON 文本编码成 UTF-8 字节；孤立代理项按替换字符处理。 */
export function encodeUtf8(text: string): Uint8Array {
  const bytes: number[] = []
  for (let index = 0; index < text.length; index++) {
    let code = text.charCodeAt(index)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const low = text.charCodeAt(index + 1)
      if (low >= 0xDC00 && low <= 0xDFFF) {
        code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
        index++
      }
      else {
        code = 0xFFFD
      }
    }
    else if (code >= 0xDC00 && code <= 0xDFFF) {
      code = 0xFFFD
    }
    if (code < 0x80) {
      bytes.push(code)
    }
    else if (code < 0x800) {
      bytes.push(0xC0 | (code >> 6), 0x80 | (code & 0x3F))
    }
    else if (code < 0x10000) {
      bytes.push(0xE0 | (code >> 12), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F))
    }
    else {
      bytes.push(0xF0 | (code >> 18), 0x80 | ((code >> 12) & 0x3F), 0x80 | ((code >> 6) & 0x3F), 0x80 | (code & 0x3F))
    }
  }
  return Uint8Array.from(bytes)
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

/**
 * 严格 JSON 解码：先拒绝重复键（含转义等价键），再交给 JSON.parse。
 * JSON.parse 会静默保留最后一个重复键，会掩盖 Hub 合同违例。
 */
export function parseJsonStrict(text: string): unknown {
  if (text.length === 0) {
    throw new Error('empty json')
  }
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}[\]]/g
  const frames: Set<string>[] = []
  for (let token = tokens.exec(text); token; token = tokens.exec(text)) {
    const value = token[0]
    if (value === '{') {
      frames.push(new Set())
    }
    else if (value === '}') {
      frames.pop()
    }
    else if (value[0] === '"') {
      let index = tokens.lastIndex
      while (index < text.length && ' \r\n\t'.includes(text.charAt(index))) {
        index++
      }
      if (text.charAt(index) === ':' && frames.length) {
        const keys = frames[frames.length - 1]!
        const key = JSON.parse(value) as string
        if (keys.has(key)) {
          throw new Error('duplicate json key')
        }
        keys.add(key)
      }
    }
  }
  return JSON.parse(text)
}
