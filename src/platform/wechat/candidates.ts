import type { SpeedTestClock } from '../../features/speed-test/index.ts'
import type { CandidateResponse } from '../speed-test/candidate-source-v1.ts'
import type { AnonymousCandidatePort } from '../speed-test/home-v1.ts'
import type { WechatRequest } from './request.ts'
import { readHostPlatform, redirectOptionForHost, requestWechat } from './request.ts'

// 候选端口在宿主层兑现 composeV1SpeedTest 的可信要求：精确 TLS 目标、禁跳转、无凭据、
// 解码前限体、有界取消。这里只做候选 GET，不复用到测速流量或私存。
const ACCEPT = 'application/json'
const RESPONSE_HEADERS = ['content-type', 'cache-control', 'x-request-id', 'retry-after']

// 开发者工具会在发送后为 redirect: 'manual' 自动追加 _wx_redirect=manual，发送前剥离拦不住，
// Hub 又一律拒收未声明的查询键，所以 DevTools 下直接用宿主默认的 follow（见 redirectOptionForHost）；
// 真机没有追加行为，仍禁跳转，不让目标脱离精确 origin。
const TOOL_REDIRECT_KEY = /[?&]_wx_redirect=manual(?=&|$)/

function stripToolParam(url: string): string {
  if (!url.includes('_wx_redirect')) {
    return url
  }
  const stripped = url.replace(TOOL_REDIRECT_KEY, '')
  // 只剩空查询时去掉问号，避免把空串当未知键。
  return stripped.includes('?') ? stripped : stripped.replace(/\?$/, '')
}

function readHeaders(raw: unknown): Record<string, string> {
  const headers: Record<string, string> = {}
  if (typeof raw !== 'object' || raw === null) {
    return headers
  }
  for (const name of RESPONSE_HEADERS) {
    for (const [key, value] of Object.entries(raw)) {
      if (key.toLowerCase() === name && typeof value === 'string') {
        headers[name] = value
      }
    }
  }
  return headers
}

export interface WechatCandidatePortOptions {
  readonly clock: Pick<SpeedTestClock, 'now'>
  /** 注入点便于离线测试；生产装配使用 requestWechat。 */
  readonly request?: WechatRequest
  /** 注入点便于离线测试；生产按宿主是否 DevTools 决定 redirect。 */
  readonly readPlatform?: () => string | undefined
}

export function createWechatCandidatePort(
  options: WechatCandidatePortOptions,
): AnonymousCandidatePort {
  const { clock, request = requestWechat, readPlatform = readHostPlatform } = options

  return {
    get({ url, maxResponseBytes, deadlineMs }) {
      const safeUrl = stripToolParam(url)
      let task: ReturnType<WechatRequest> | undefined
      let settled = false
      let watchdog: ReturnType<typeof setTimeout> | undefined
      let resolve!: (value: CandidateResponse) => void
      let reject!: (reason: unknown) => void
      const promise = new Promise<CandidateResponse>((onSuccess, onFailure) => {
        resolve = onSuccess
        reject = onFailure
      })

      const settle = () => {
        settled = true
        if (watchdog !== undefined) {
          clearTimeout(watchdog)
          watchdog = undefined
        }
      }

      try {
        task = request({
          url: safeUrl,
          method: 'GET',
          header: { 'accept': ACCEPT, 'accept-encoding': 'identity', 'cache-control': 'no-cache, no-store, max-age=0' },
          timeout: deadlineMs,
          ...redirectOptionForHost(readPlatform()),
          // 缓存与 Profile 一律不复用；禁跳转只能落在真机上，见 redirectOptionForHost。
          enableCache: false,
          enableProfile: false,
          dataType: 'other',
          responseType: 'arraybuffer',
          success(response) {
            if (settled) {
              return
            }
            settle()
            if (!(response.data instanceof ArrayBuffer) || response.data.byteLength < 1
              || response.data.byteLength > maxResponseBytes) {
              reject(new Error('candidate response rejected'))
              return
            }
            resolve({
              status: response.statusCode,
              body: response.data,
              headers: readHeaders(response.header),
            })
          },
          fail(error) {
            if (settled) {
              return
            }
            settle()
            // 取消与超时都按不可用处理：候选接口不在失败时自动重发。
            reject(new Error(error.errMsg))
          },
          complete() {},
        })
      }
      catch (reason) {
        settle()
        reject(reason)
        return { result: promise, cancel: () => {} }
      }

      // 宿主计时不一定覆盖整个截止；到点仍未回调时主动中止，避免占住首页的进行中状态。
      const remaining = Math.max(0, deadlineMs - Math.max(0, clock.now()))
      const timer = setTimeout(() => {
        if (settled) {
          return
        }
        settle()
        try {
          task?.abort()
        }
        catch {
          // 宿主拒绝重复中止时不影响已封存的结果。
        }
        reject(new Error('candidate request timed out'))
      }, remaining)
      watchdog = timer

      return {
        result: promise,
        cancel() {
          if (settled) {
            return
          }
          settle()
          try {
            task?.abort()
          }
          catch {
            // 同上：中止失败不改变结果。
          }
          reject(new Error('candidate request cancelled'))
        },
      }
    },
  }
}
