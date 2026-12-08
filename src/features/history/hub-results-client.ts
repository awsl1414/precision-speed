import type { SaveIntent } from '../../platform/hub/contract.ts'
import type { HubResultsBodyValue } from '../../platform/hub/results-port.ts'
import type { HubHttpResponse, HubTask } from '../../platform/hub/transport.ts'
import type {
  OwnClaimApplied,
  OwnClaimPreview,
  OwnPrivateResult,
  OwnPublicationChange,
  OwnPublicationPreview,
  OwnReceiptAction,
  OwnResultReceipt,
  OwnResultsPage,
  OwnResultsResult,
  OwnResultSummary,
  OwnSaveOutcome,
} from './hub-results-contract.ts'
import { isSaveIntent, RESULT_REVISION_HEADER } from '../../platform/hub/contract.ts'
import { appBase } from '../../platform/hub/transport.ts'
import {
  decodeOwnResultsResponse,
  failure,
  isOpaqueToken,
  isReceiptAction,
  isUuidV4,
  ok,
  readClaimApplied,
  readClaimPreview,
  readDeleteReceiptResult,
  readPrivateResult,
  readPublicationChange,
  readPublicationPreview,
  readReceipt,
  readResultsPage,
  readSaveOutcome,
  RESULTS_PAGE_LIMIT,
  RESULTS_PAGE_MAX_LIMIT,
} from './hub-results-contract.ts'

export type OwnResultsTask<T> = HubTask<OwnResultsResult<T>>

// 部署标识、API 目标、应用 UUID、本人主体与两枚进程内引用标记共同构成“原作用域”。
// 引用标记在换号、退出、凭证替换或离开原上下文时更换，不能是令牌或令牌摘要。
export interface OwnResultsScope {
  readonly deployment: string
  readonly apiTarget: string
  readonly appId: string
  readonly subjectId: string
  readonly credentialInstance: object
  readonly continuity: object
  /** 当前账号与原游客双证同时成立时认领才可用。 */
  readonly claim: boolean
}

export interface OwnResultsRequest {
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly path: string
  readonly query?: readonly (readonly [string, string])[]
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Readonly<Record<string, HubResultsBodyValue>>
}

// 受信组合层实现。requestOnce 必须只访问给定 URL、校验 HTTPS、禁跳转、无 Cookie、无缓存、
// 不自动重试，并在最终出站时按精确作用域加入唯一 Bearer（认领另加原游客令牌）。
export interface OwnResultsSessionPort {
  readonly current: () => OwnResultsScope | undefined
  readonly onChange: (listener: () => void) => () => void
  readonly requestOnce: (expected: OwnResultsScope, request: OwnResultsRequest) => HubTask<HubHttpResponse>
}

export interface OwnResultsClientOptions {
  readonly origin: unknown
  readonly app: unknown
  readonly environment: unknown
  readonly session: OwnResultsSessionPort
  readonly now?: () => number
}

export interface OwnResultsListInput {
  readonly limit?: number
  readonly cursor?: string
}

export interface OwnResultsClient {
  readonly available: boolean
  readonly base: string | undefined
  readonly environment: string | undefined
  readonly scope: () => OwnResultsScope | undefined
  readonly onChange: (listener: () => void) => () => void
  readonly list: (scope: OwnResultsScope, input?: OwnResultsListInput) => OwnResultsTask<OwnResultsPage>
  readonly save: (scope: OwnResultsScope, resultId: string, input: { readonly summary: OwnResultSummary, readonly intent: SaveIntent }) => OwnResultsTask<OwnSaveOutcome>
  readonly get: (scope: OwnResultsScope, resultId: string) => OwnResultsTask<OwnPrivateResult>
  readonly remove: (scope: OwnResultsScope, resultId: string, expected: { readonly resultRevision: string, readonly actionKey: string }) => OwnResultsTask<{ readonly resultId: string }>
  readonly publicationPreview: (scope: OwnResultsScope, resultId: string) => OwnResultsTask<OwnPublicationPreview>
  readonly publish: (scope: OwnResultsScope, resultId: string, expected: { readonly publicationRevision: string, readonly actionKey: string }) => OwnResultsTask<OwnPublicationChange>
  readonly withdraw: (scope: OwnResultsScope, resultId: string, expected: { readonly publicationRevision: string, readonly actionKey: string }) => OwnResultsTask<OwnPublicationChange>
  readonly claimPreviews: (scope: OwnResultsScope, resultId: string, actionKey: string) => OwnResultsTask<OwnClaimPreview>
  readonly claim: (scope: OwnResultsScope, resultId: string, expected: { readonly claimToken: string, readonly actionKey: string }) => OwnResultsTask<OwnClaimApplied>
  readonly receipt: (scope: OwnResultsScope, action: OwnReceiptAction, key: string) => OwnResultsTask<OwnResultReceipt>
  readonly dispose: () => void
}

const PRODUCT_PREFIX = '/precision-speed'
const MAX_CURSOR = 4096

function tryRead<T>(read: () => T): T | undefined {
  try {
    return read()
  }
  catch {
    return undefined
  }
}

function scopeString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function reference(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}

function validScope(value: unknown): value is OwnResultsScope {
  if (!reference(value)) {
    return false
  }
  const scope = value as Partial<OwnResultsScope>
  return scopeString(scope.deployment) && scopeString(scope.apiTarget) && scopeString(scope.appId)
    && scopeString(scope.subjectId) && reference(scope.credentialInstance) && reference(scope.continuity)
    && typeof scope.claim === 'boolean'
}

// 页面与确认层用它判断原作用域是否仍然有效；引用标记与主体字段共同构成同一身份。
export function sameOwnResultsScope(a: OwnResultsScope, b: OwnResultsScope): boolean {
  return a.deployment === b.deployment && a.apiTarget === b.apiTarget && a.appId === b.appId
    && a.subjectId === b.subjectId && a.credentialInstance === b.credentialInstance && a.continuity === b.continuity
}

function printable(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7F) {
      return false
    }
  }
  return true
}

function delivered<T>(value: OwnResultsResult<T>): OwnResultsTask<T> {
  return { result: Promise.resolve(value), cancel: () => {} }
}

export function createOwnResultsClient(options: OwnResultsClientOptions): OwnResultsClient {
  const base = appBase(options.origin, options.app)
  const environment = typeof options.environment === 'string'
    && options.environment.length > 0 && options.environment.trim() === options.environment
    ? options.environment
    : undefined
  const session = options.session
  const available = Boolean(base && environment && session
    && typeof session.current === 'function' && typeof session.onChange === 'function'
    && typeof session.requestOnce === 'function')
  const now = options.now ?? (() => Date.now())
  const active = new Set<() => void>()

  function current(): OwnResultsScope | undefined {
    if (!available) {
      return
    }
    const scope = tryRead(() => session.current())
    return validScope(scope) ? scope : undefined
  }

  function readableScope(scope: OwnResultsScope): OwnResultsResult<OwnResultsScope> {
    const captured = current()
    return captured && sameOwnResultsScope(scope, captured) ? ok(captured) : failure('SESSION_CHANGED')
  }

  function send<T>(
    scope: OwnResultsScope,
    request: OwnResultsRequest,
    accepted: readonly number[],
    parse: (body: unknown, expected: { readonly status: number, readonly actionKey?: string }) => T | undefined,
    actionKey?: string,
  ): OwnResultsTask<T> {
    if (!available || !base) {
      return delivered(failure('UNAVAILABLE'))
    }
    const granted = readableScope(scope)
    if (!granted.ok) {
      return delivered(granted)
    }
    const captured = granted.value
    let stop: (() => void) | undefined
    let done = false
    let finish!: (value: OwnResultsResult<T>) => void
    const result = new Promise<OwnResultsResult<T>>((resolve) => {
      finish = resolve
    })
    const cancel = () => {
      if (done) {
        return
      }
      done = true
      active.delete(cancel)
      const abort = stop
      stop = undefined
      finish(failure('CANCELLED'))
      tryRead(() => abort?.())
    }
    const settle = (value: OwnResultsResult<T>) => {
      if (done) {
        return
      }
      done = true
      active.delete(cancel)
      stop = undefined
      finish(value)
    }
    active.add(cancel)
    const outgoing: OwnResultsRequest = {
      ...request,
      path: `${base}${request.path}`,
      headers: { ...request.headers, 'Cache-Control': 'no-store' },
    }
    let task: HubTask<HubHttpResponse> | undefined
    try {
      task = session.requestOnce(captured, outgoing)
    }
    catch {
      task = undefined
    }
    if (!task) {
      settle(failure('UNAVAILABLE'))
      return { result, cancel }
    }
    stop = () => task?.cancel()
    if (!active.has(cancel)) {
      tryRead(() => task?.cancel())
      return { result, cancel }
    }
    void task.result.then((response) => {
      if (!active.has(cancel)) {
        return
      }
      // 迟到响应不能落到新账号、新部署或新凭证上。
      const latest = current()
      if (!latest || !sameOwnResultsScope(captured, latest)) {
        return settle(failure('SESSION_CHANGED'))
      }
      const decoded = decodeOwnResultsResponse(response, accepted)
      if (!decoded.ok) {
        return settle(decoded)
      }
      const parsed = tryRead(() => parse(decoded.value.body, { status: decoded.value.status, actionKey }))
      return settle(parsed === undefined ? failure('PROTOCOL') : ok(parsed))
    }, () => settle(failure('UNAVAILABLE')))
    return { result, cancel }
  }

  function resultsPath(suffix: string): string {
    return `${PRODUCT_PREFIX}/me/results${suffix}`
  }

  function list(scope: OwnResultsScope, input: OwnResultsListInput = {}): OwnResultsTask<OwnResultsPage> {
    const limit = input.limit ?? RESULTS_PAGE_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > RESULTS_PAGE_MAX_LIMIT) {
      return delivered(failure('INVALID'))
    }
    const query: (readonly [string, string])[] = [['limit', String(limit)]]
    if (input.cursor !== undefined) {
      if (typeof input.cursor !== 'string' || !input.cursor || input.cursor.length > MAX_CURSOR || !printable(input.cursor)) {
        return delivered(failure('INVALID'))
      }
      query.push(['cursor', input.cursor])
    }
    return send(scope, { method: 'GET', path: resultsPath(''), query }, [200], body => readResultsPage(body, now()))
  }

  function get(scope: OwnResultsScope, resultId: string): OwnResultsTask<OwnPrivateResult> {
    if (!isUuidV4(resultId)) {
      return delivered(failure('INVALID'))
    }
    return send(scope, { method: 'GET', path: resultsPath(`/${resultId}`) }, [200], body => readPrivateResult(body, now()))
  }

  // 保存用路径上的 resultId 作幂等键；`intent` 缺省 `auto`，`explicit` 只绕过部署开关。
  function save(
    scope: OwnResultsScope,
    resultId: string,
    input: { readonly summary: OwnResultSummary, readonly intent: SaveIntent },
  ): OwnResultsTask<OwnSaveOutcome> {
    if (!isUuidV4(resultId) || !isSaveIntent(input.intent)) {
      return delivered(failure('INVALID'))
    }
    return send(scope, {
      method: 'PUT',
      path: resultsPath(`/${resultId}`),
      headers: { 'Content-Type': 'application/json' },
      body: { summary: { ...input.summary }, intent: input.intent },
    }, [200], body => readSaveOutcome(body, resultId, now()))
  }

  function remove(scope: OwnResultsScope, resultId: string, expected: { readonly resultRevision: string, readonly actionKey: string }): OwnResultsTask<{ readonly resultId: string }> {
    if (!isUuidV4(resultId) || !isOpaqueToken(expected.resultRevision) || !isUuidV4(expected.actionKey)) {
      return delivered(failure('INVALID'))
    }
    return send(scope, {
      method: 'DELETE',
      path: resultsPath(`/${resultId}`),
      headers: { [RESULT_REVISION_HEADER]: expected.resultRevision, 'Idempotency-Key': expected.actionKey },
    }, [200], (body) => {
      const receipt = readReceipt(body, 'delete', expected.actionKey)
      if (!receipt || receipt.outcome !== 'applied') {
        return
      }
      return readDeleteReceiptResult(receipt.result, resultId)
    }, expected.actionKey)
  }

  function publicationPreview(scope: OwnResultsScope, resultId: string): OwnResultsTask<OwnPublicationPreview> {
    if (!isUuidV4(resultId)) {
      return delivered(failure('INVALID'))
    }
    return send(scope, { method: 'GET', path: resultsPath(`/${resultId}/publication-preview`) }, [200], body => readPublicationPreview(body, resultId, now()))
  }

  function publicationChange(scope: OwnResultsScope, resultId: string, action: 'publish' | 'unpublish', request: OwnResultsRequest, actionKey: string) {
    return send(scope, request, [200], (body) => {
      const receipt = readReceipt(body, action, actionKey)
      if (!receipt || receipt.outcome !== 'applied') {
        return
      }
      return readPublicationChange(receipt.result, resultId, now())
    }, actionKey)
  }

  function publish(scope: OwnResultsScope, resultId: string, expected: { readonly publicationRevision: string, readonly actionKey: string }): OwnResultsTask<OwnPublicationChange> {
    if (!isUuidV4(resultId) || !isOpaqueToken(expected.publicationRevision) || !isUuidV4(expected.actionKey)) {
      return delivered(failure('INVALID'))
    }
    return publicationChange(scope, resultId, 'publish', {
      method: 'PUT',
      path: resultsPath(`/${resultId}/publication`),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': expected.actionKey },
      body: { expectedPublicationRevision: expected.publicationRevision },
    }, expected.actionKey)
  }

  function withdraw(scope: OwnResultsScope, resultId: string, expected: { readonly publicationRevision: string, readonly actionKey: string }): OwnResultsTask<OwnPublicationChange> {
    if (!isUuidV4(resultId) || !isOpaqueToken(expected.publicationRevision) || !isUuidV4(expected.actionKey)) {
      return delivered(failure('INVALID'))
    }
    return publicationChange(scope, resultId, 'unpublish', {
      method: 'DELETE',
      path: resultsPath(`/${resultId}/publication`),
      headers: {
        'X-Expected-Publication-Revision': expected.publicationRevision,
        'Idempotency-Key': expected.actionKey,
      },
    }, expected.actionKey)
  }

  function claimPreviews(scope: OwnResultsScope, resultId: string, actionKey: string): OwnResultsTask<OwnClaimPreview> {
    if (!isUuidV4(resultId) || !isUuidV4(actionKey)) {
      return delivered(failure('INVALID'))
    }
    // 认领只在当前账号与原游客双证同时成立时可用；缺一证不改用单证重试。
    if (scope.claim !== true) {
      return delivered(failure('AUTH_REQUIRED'))
    }
    // 认领预览是必须带 `Idempotency-Key` 的空正文 POST。
    return send(scope, {
      method: 'POST',
      path: resultsPath(`/${resultId}/claim-preview`),
      headers: { 'Idempotency-Key': actionKey },
    }, [201], body => readClaimPreview(body, resultId, now()), actionKey)
  }

  function claim(scope: OwnResultsScope, resultId: string, expected: { readonly claimToken: string, readonly actionKey: string }): OwnResultsTask<OwnClaimApplied> {
    if (!isUuidV4(resultId) || typeof expected.claimToken !== 'string' || !expected.claimToken
      || expected.claimToken.length > 4096 || !isUuidV4(expected.actionKey)) {
      return delivered(failure('INVALID'))
    }
    if (scope.claim !== true) {
      return delivered(failure('AUTH_REQUIRED'))
    }
    return send(scope, {
      method: 'PUT',
      path: resultsPath(`/${resultId}/claim`),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': expected.actionKey },
      body: { claimToken: expected.claimToken },
    }, [200], (body) => {
      const receipt = readReceipt(body, 'claim', expected.actionKey)
      if (!receipt || receipt.outcome !== 'applied') {
        return
      }
      return readClaimApplied(receipt.result, resultId, now())
    }, expected.actionKey)
  }

  function receipt(scope: OwnResultsScope, action: OwnReceiptAction, key: string): OwnResultsTask<OwnResultReceipt> {
    if (!isReceiptAction(action) || !isOpaqueToken(key)) {
      return delivered(failure('INVALID'))
    }
    return send(scope, {
      method: 'GET',
      path: resultsPath(`/receipts/${action}/${key}`),
    }, [200], body => readReceipt(body, action, key))
  }

  return {
    available,
    base,
    environment,
    scope: current,
    onChange: listener => session.onChange(listener),
    list,
    save,
    get,
    remove,
    publicationPreview,
    publish,
    withdraw,
    claimPreviews,
    claim,
    receipt,
    dispose() {
      for (const cancel of [...active]) {
        cancel()
      }
    },
  }
}
