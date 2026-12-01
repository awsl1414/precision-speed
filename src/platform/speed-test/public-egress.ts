import type { PublicIpSource } from '../../features/network-info/index.ts'
import type { RoundClock } from '../../features/speed-test/candidate-round-contract.ts'
import type { AnonymousHubGet, AnonymousHubResponse } from './anonymous-hub.ts'
import { publicIp } from '../../features/network-info/public-ip.ts'
import { runTimedOperation } from '../../features/speed-test/round-timed-operation.ts'
import { isHubAppKey } from './anonymous-hub.ts'
import { readHttpsOrigin } from './candidate-dto-v1.ts'
import { readAscii, verifyResponseHeaders } from './http-response.ts'

export const PUBLIC_EGRESS_LIMIT_MS = 1_200
export const PUBLIC_EGRESS_MAX_BYTES = 4_096

export interface PublicEgressResponse extends AnonymousHubResponse {
  readonly responseUrl: string
}

// 端口须证明实际 TLS 响应 URL，并在缓冲前限体。验证回执不能撤销已发生的跳转、缓存读取、凭据发送或重发；取消必须释放在途请求。
export type TrustedPublicEgressPort = AnonymousHubGet<PublicEgressResponse>

function readAddress(response: PublicEgressResponse, url: string): string | null {
  try {
    const { body, headers, responseUrl, status } = response
    if (status !== 200 || responseUrl !== url || !(body instanceof ArrayBuffer)
      || body.byteLength === 0 || body.byteLength > PUBLIC_EGRESS_MAX_BYTES) {
      return null
    }
    const length = verifyResponseHeaders({ statusCode: status, header: headers }, {
      status: 200,
      mediaType: 'application/json',
      maxResponseBytes: PUBLIC_EGRESS_MAX_BYTES,
      allowUnknownLength: true,
    })
    if (length !== undefined && length !== body.byteLength) {
      return null
    }
    // Hub 仅返回 ASCII 地址。匹配单字段 JSON，避免解析器吞掉同名重复字段。
    const match = /^[\t\n\r ]*\{[\t\n\r ]*("(?:[^"\\]|\\.)*")[\t\n\r ]*:[\t\n\r ]*("(?:[^"\\]|\\.)*")[\t\n\r ]*\}[\t\n\r ]*$/.exec(readAscii(body))
    return match && JSON.parse(match[1]) === 'ipAddress' ? publicIp(JSON.parse(match[2])) : null
  }
  catch {
    return null
  }
}

export function createPublicEgressSource(input: {
  readonly origin: unknown
  readonly appKey: unknown
  readonly clock: RoundClock
  readonly trusted?: TrustedPublicEgressPort
}): PublicIpSource | undefined {
  const { appKey, clock, trusted } = input
  const origin = readHttpsOrigin(input.origin)
  if (!origin || !isHubAppKey(appKey) || !trusted) {
    return undefined
  }
  const url = `${origin}/api/v1/apps/${appKey}/precision-speed/network-info/public-egress`
  let inFlight = false
  return {
    read() {
      if (inFlight) {
        return { promise: Promise.resolve(null), abort() {} }
      }
      const deadlineMs = clock.now() + PUBLIC_EGRESS_LIMIT_MS
      inFlight = true
      let cancelled = false
      const operation = runTimedOperation(clock, deadlineMs, () => trusted.get({ url, maxResponseBytes: PUBLIC_EGRESS_MAX_BYTES, deadlineMs }))
      return {
        promise: operation.result.then((outcome) => {
          inFlight = false
          return !cancelled && outcome.kind === 'received' && clock.now() < deadlineMs ? readAddress(outcome.value, url) : null
        }),
        abort() {
          cancelled = true
          operation.cancel()
        },
      }
    },
  }
}
