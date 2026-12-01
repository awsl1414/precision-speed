import type { RoundOperation } from '../../features/speed-test/candidate-round-contract.ts'

export interface AnonymousHubResponse {
  readonly status: number
  readonly body: ArrayBuffer
  readonly headers: Readonly<Record<string, unknown>>
}

export interface AnonymousHubGet<Response> {
  readonly get: (input: {
    readonly url: string
    readonly maxResponseBytes: number
    readonly deadlineMs: number
  }) => RoundOperation<Response>
}

export function isHubAppKey(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 63 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(value)?.[0] === value
}
