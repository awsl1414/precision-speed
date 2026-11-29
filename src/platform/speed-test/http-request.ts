import type {
  SpeedTestChannelFailureKind,
  SpeedTestClock,
  SpeedTestRequest,
  SpeedTestStopReason,
} from '../../features/speed-test/index.ts'
import type { WechatRequest, WechatResponseHeaders } from '../wechat/request.ts'
import type { HttpResponsePolicy } from './http-response.ts'
import { requestWechat } from '../wechat/request.ts'
import { acceptsStatus, failRequest, HttpRequestFailure, verifyResponseHeaders } from './http-response.ts'

export interface HttpRequestDependencies {
  readonly clock: Pick<SpeedTestClock, 'now' | 'schedule'>
  readonly request?: WechatRequest
}

type Exchange = {
  readonly url: string
  readonly policy: HttpResponsePolicy
  readonly timeoutMs: number
} & ({ readonly method: 'GET' } | { readonly method: 'POST', readonly data: ArrayBuffer })

export function rejectedRequest<T>(kind: SpeedTestChannelFailureKind): SpeedTestRequest<T> {
  return { promise: Promise.reject(new HttpRequestFailure(kind)), abort() {} }
}

export function requestBinary<T>(
  { clock, request = requestWechat }: HttpRequestDependencies,
  exchange: Exchange,
  result: (data: ArrayBuffer, elapsedMs: number, response: WechatResponseHeaders & { statusCode: number }) => T,
): SpeedTestRequest<T> {
  const { url, method, timeoutMs, policy } = exchange
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    return rejectedRequest('timeout')
  }

  const startedAt = clock.now()
  let task: ReturnType<WechatRequest> | undefined
  let cancelTimeout: (() => void) | undefined
  let detachHeaders: (() => void) | undefined
  let settled = false
  let abortPending = false
  let declaredBytes: number | undefined
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onSuccess, onFailure) => {
    resolve = onSuccess
    reject = onFailure
  })

  function cleanup() {
    const cancel = cancelTimeout
    cancelTimeout = undefined
    cancel?.()
    if (detachHeaders) {
      const detach = detachHeaders
      detachHeaders = undefined
      try {
        detach()
      }
      catch {
        // 部分宿主在任务结束时已移除监听，仍须尝试中止句柄。
      }
    }
    if (abortPending && task) {
      abortPending = false
      try {
        task.abort()
      }
      catch {
        // 宿主拒绝重复中止时，已封存的回调仍不能改变结果。
      }
    }
  }

  function stop(kind: SpeedTestStopReason, abort: boolean) {
    if (settled) {
      return
    }
    settled = true
    abortPending = abort
    cleanup()
    reject(new HttpRequestFailure(kind))
  }

  function onHeaders(response: WechatResponseHeaders) {
    if (settled) {
      return
    }
    try {
      const bytes = verifyResponseHeaders(response, policy)
      if (declaredBytes !== undefined && bytes !== declaredBytes) {
        failRequest('protocol')
      }
      declaredBytes = bytes
    }
    catch (reason) {
      stop(reason instanceof HttpRequestFailure ? reason.kind : 'protocol', true)
    }
  }

  const abort = () => stop('aborted', true)
  const expire = () => stop('timeout', true)
  const timeout = Math.floor(timeoutMs)
  cancelTimeout = clock.schedule(timeout, expire)
  if (settled) {
    cleanup()
    return { promise, abort }
  }

  try {
    task = request({
      url,
      method,
      ...(method === 'POST' && { data: exchange.data }),
      header: {
        'accept': policy.mediaType,
        'accept-encoding': 'identity',
        'cache-control': 'no-cache, no-store, max-age=0',
        'pragma': 'no-cache',
        ...(method === 'POST' && { 'content-type': 'application/octet-stream' }),
      },
      timeout,
      // 部分宿主仍可能跟随跳转，准入需在实际 iOS 和 Android 微信 HTTPS 链路确认无跳转。
      redirect: 'manual',
      enableCache: false,
      enableProfile: false,
      dataType: 'other',
      responseType: 'arraybuffer',
      success(response) {
        if (settled) {
          return
        }
        const elapsedMs = clock.now() - startedAt
        if (elapsedMs >= timeout) {
          expire()
          return
        }
        try {
          if (!acceptsStatus(policy, response.statusCode)) {
            failRequest('http')
          }
          const bytes = verifyResponseHeaders(response, policy)
          if ((declaredBytes !== undefined && bytes !== declaredBytes) || !(response.data instanceof ArrayBuffer)
            || response.data.byteLength < 1 || response.data.byteLength > policy.maxResponseBytes
            || (bytes !== undefined && response.data.byteLength !== bytes)) {
            failRequest('protocol')
          }
          const value = result(response.data, elapsedMs, response)
          settled = true
          cleanup()
          resolve(value)
        }
        catch (reason) {
          stop(reason instanceof HttpRequestFailure ? reason.kind : 'protocol', true)
        }
      },
      fail({ errMsg }) {
        const kind = /timeout|timed[ _-]?out/i.test(errMsg)
          ? 'timeout'
          : /abort/i.test(errMsg) ? 'aborted' : 'network'
        stop(kind, false)
      },
      complete() {
        stop('network', false)
      },
    })
    // 部分宿主异常路径会同步回调，句柄赋值后再处理此前要求的中止。
    if (settled) {
      cleanup()
    }
    else {
      const activeTask = task
      detachHeaders = () => activeTask.offHeadersReceived(onHeaders)
      activeTask.onHeadersReceived(onHeaders)
    }
  }
  catch {
    stop('network', true)
  }
  return { promise, abort }
}
