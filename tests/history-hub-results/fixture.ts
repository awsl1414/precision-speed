import type { OwnResultsScope, OwnResultsSessionPort } from '../../src/features/history/hub-results-client.ts'
import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import { setImmediate } from 'node:timers/promises'

// 取自冻结合同 `ps-speed-score-reconciled.HE1rfb9i/fixture-v1.json` 的规范事实。
// 只使用 `.invalid` 合成站点、随机隔离作用域与固定时钟，不连接任何 Hub 或站点。
export const NOW = 1796083200000
export const COMPLETED_AT = 1796083199000
export const PUBLICATION_WINDOW_MS = 168 * 60 * 60 * 1000
export const RETENTION_MS = 1209600000
export const APP_KEY = 'ps-a'
export const ORIGIN = 'https://hub.example.invalid'
export const ENVIRONMENT = 'fixture-deploy'
export const APP_ID = '00000000-0000-4000-8000-000000000001'
export const MEMBER_A = 'aabbccdd-1234-4321-a123-000000000001'
export const MEMBER_B = 'aabbccdd-1234-4321-a123-000000000002'
export const RESULT_ID = 'd0000000-0000-4000-8000-000000000003'
export const ROUND_ID = 'd0000000-0000-4000-8000-000000000001'
export const ACTION_KEY = 'd0000000-0000-4000-8000-000000000002'
export const SECOND_ACTION_KEY = 'd0000000-0000-4000-8000-000000000004'
export const SECOND_RESULT_ID = 'd0000000-0000-4000-8000-000000000005'
export const PUBLICATION_ID = 'e0000000-0000-4000-8000-000000000001'
export const PUBLICATION_REVISION = 'fixture-publication-rev-9'
export const REVISION = 'fixture-result-rev-3'
export const CLAIM_TOKEN = 'fixture-claim-token-1'

export function summary(overrides: Record<string, unknown> = {}) {
  return {
    nodeId: 'fixture-site-a',
    methodId: 'fixture-method-a',
    completedAtMs: COMPLETED_AT,
    downloadBps: 10000000,
    uploadBps: 4000000,
    latencyMs: 28,
    ...overrides,
  }
}

export function notPublished() {
  return { state: 'notPublished', publicationId: null, publicationRevision: null, expiresAtMs: null }
}

export function published() {
  return {
    state: 'published',
    publicationId: PUBLICATION_ID,
    publicationRevision: PUBLICATION_REVISION,
    expiresAtMs: COMPLETED_AT + PUBLICATION_WINDOW_MS,
  }
}

export function withdrawn() {
  return {
    state: 'withdrawn',
    publicationId: null,
    publicationRevision: null,
    expiresAtMs: null,
  }
}

export function privateResult(overrides: Record<string, unknown> = {}) {
  return {
    resultId: RESULT_ID,
    roundId: ROUND_ID,
    revision: REVISION,
    summary: summary(),
    savedAtMs: COMPLETED_AT + 500,
    retainedUntilMs: COMPLETED_AT + RETENTION_MS,
    publication: notPublished(),
    comparisonKey: 'fixture-comparison-key',
    ...overrides,
  }
}

export function resultsPage(items: unknown[] = [privateResult()], nextCursor: string | null = null, asOfMs = NOW) {
  return { items, nextCursor, asOfMs }
}

export function publicItem(overrides: Record<string, unknown> = {}) {
  return {
    publicationId: PUBLICATION_ID,
    nodeId: 'fixture-site-a',
    nodeLabel: '合成节点',
    methodId: 'fixture-method-a',
    completedAtMs: COMPLETED_AT,
    downloadBps: 10000000,
    uploadBps: 4000000,
    latencyMs: 28,
    publishedAtMs: COMPLETED_AT + 1000,
    expiresAtMs: COMPLETED_AT + PUBLICATION_WINDOW_MS,
    source: 'userShare',
    ...overrides,
  }
}

export function publicationPreview(overrides: Record<string, unknown> = {}) {
  return {
    resultId: RESULT_ID,
    publicationRevision: PUBLICATION_REVISION,
    state: 'notPublished',
    publicItem: publicItem(),
    eligible: true,
    expiresAtMs: COMPLETED_AT + PUBLICATION_WINDOW_MS,
    ...overrides,
  }
}

export function publicationReceipt(action: 'publish' | 'unpublish', key = ACTION_KEY, state = action === 'publish' ? 'published' : 'withdrawn') {
  return {
    action,
    key,
    outcome: 'applied',
    appliedAtMs: NOW,
    result: {
      resultId: RESULT_ID,
      publicationRevision: `${PUBLICATION_REVISION}-${state}`,
      state,
      expiresAtMs: COMPLETED_AT + PUBLICATION_WINDOW_MS,
    },
  }
}

export function deleteReceipt(key = ACTION_KEY) {
  return { action: 'delete', key, outcome: 'applied', appliedAtMs: NOW, result: { resultId: RESULT_ID } }
}

export function claimReceipt(key = ACTION_KEY) {
  return {
    action: 'claim',
    key,
    outcome: 'applied',
    appliedAtMs: NOW,
    result: {
      resultId: RESULT_ID,
      revision: 'fixture-result-rev-claimed',
      retainedUntilMs: COMPLETED_AT + RETENTION_MS,
      comparisonKey: 'fixture-comparison-key',
    },
  }
}

export function claimPreview(overrides: Record<string, unknown> = {}) {
  return {
    claimToken: CLAIM_TOKEN,
    expiresAtMs: NOW + 60000,
    resultId: RESULT_ID,
    revision: REVISION,
    summary: summary(),
    retainedUntilMs: COMPLETED_AT + RETENTION_MS,
    ...overrides,
  }
}

export function errorBody(code: string) {
  return { code, message: 'fixture', details: null }
}

export const jsonHeaders: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-request-id': 'fixture-request',
})

export interface HostCall {
  readonly scope: OwnResultsScope
  readonly request: { readonly method: string, readonly path: string, readonly query?: readonly (readonly [string, string])[], readonly headers?: Readonly<Record<string, string>>, readonly body?: Readonly<Record<string, unknown>> }
  reply: (body: unknown, status?: number, headers?: Record<string, string>) => void
  cancel: () => void
}

export interface HistoryResultsHost {
  readonly port: OwnResultsSessionPort
  readonly calls: HostCall[]
  readonly cancellations: string[]
  readonly scopeRef: { current: OwnResultsScope | undefined }
  scope: () => OwnResultsScope | undefined
  change: (patch?: Partial<OwnResultsScope> & { readonly newCredential?: boolean }) => OwnResultsScope | undefined
  revoke: () => void
}

export function createHost(options: { readonly claim?: boolean, readonly subject?: string, readonly now?: number } = {}): HistoryResultsHost {
  const now = options.now ?? NOW
  const credentialInstance = Object.freeze({})
  const scopeRef: { current: OwnResultsScope | undefined } = { current: undefined }
  const listeners = new Set<() => void>()
  const calls: HostCall[] = []
  const cancellations: string[] = []
  let credential = credentialInstance
  function make(patch: Partial<OwnResultsScope> = {}, fresh = false): OwnResultsScope {
    if (fresh) {
      credential = Object.freeze({})
    }
    return Object.freeze({
      deployment: ENVIRONMENT,
      apiTarget: 'fixture-target',
      appId: APP_ID,
      subjectId: options.subject ?? MEMBER_A,
      credentialInstance: credential,
      continuity: Object.freeze({}),
      claim: options.claim ?? false,
      ...patch,
    })
  }
  scopeRef.current = make()
  function notify() {
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const host: HistoryResultsHost = {
    port: {
      current: () => scopeRef.current,
      onChange(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      requestOnce(expected, request) {
        if (expected !== scopeRef.current) {
          throw new Error('request used a stale scope')
        }
        let settle!: (response: HubHttpResponse) => void
        let reject!: (reason: Error) => void
        const result = new Promise<HubHttpResponse>((resolve, fail) => {
          settle = resolve
          reject = fail
        })
        let cancelled = false
        const key = `${request.method} ${request.path}`
        calls.push({
          scope: expected,
          request,
          reply(body, status = 200, headers = {}) {
            if (!cancelled) {
              settle({ status, headers: { ...jsonHeaders, ...headers }, body })
            }
          },
          cancel() {
            if (!cancelled) {
              cancelled = true
              cancellations.push(key)
              reject(new Error('cancelled'))
            }
          },
        })
        return {
          result,
          cancel() {
            if (!cancelled) {
              cancelled = true
              cancellations.push(key)
            }
          },
        }
      },
    },
    calls,
    cancellations,
    scopeRef,
    scope: () => scopeRef.current,
    change(patch = {}) {
      const { newCredential, ...rest } = patch
      scopeRef.current = make(rest, newCredential === true)
      notify()
      return scopeRef.current
    },
    revoke() {
      scopeRef.current = undefined
      notify()
    },
  }
  void now
  return host
}

export const tick = () => setImmediate()

export async function settle<T>(task: { result: Promise<T> }): Promise<T> {
  return task.result
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
