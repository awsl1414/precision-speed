import type { HubTask } from '../../platform/hub/transport.ts'
import type { OwnResultsClient, OwnResultsListInput, OwnResultsScope, OwnResultsSessionPort, OwnResultsTask } from './hub-results-client.ts'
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
} from './hub-results-contract.ts'
import { createOwnResultsClient } from './hub-results-client.ts'
import { failure, isActionKey } from './hub-results-contract.ts'

// 受信组合层注入的绑定：HTTPS Hub origin、应用段、部署标识、当前会话端口和宿主安全动作键源。
// 页面参数、环境变量和旧云配置都不构成准入；替换绑定即销毁旧客户端与在途任务。
export interface HubHistoryResultsBinding {
  readonly origin: unknown
  readonly app: unknown
  readonly environment: unknown
  readonly session: OwnResultsSessionPort
  readonly createActionKey: () => string | undefined
  readonly now?: () => number
}

interface Binding {
  readonly client: OwnResultsClient
  readonly createActionKey: () => string | undefined
}

function delivered<T>(value: OwnResultsResult<T>): OwnResultsTask<T> {
  return { result: Promise.resolve(value), cancel: () => {} }
}

function createBinding(options: HubHistoryResultsBinding): Binding | undefined {
  const client = createOwnResultsClient({
    origin: options.origin,
    app: options.app,
    environment: options.environment,
    session: options.session,
    ...(options.now ? { now: options.now } : {}),
  })
  if (!client.available || typeof options.createActionKey !== 'function') {
    client.dispose()
    return
  }
  return { client, createActionKey: options.createActionKey }
}

let active: Binding | undefined
let unsubscribeSession: (() => void) | undefined
const listeners = new Set<() => void>()

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener()
    }
    catch {
      // 单个页面异常不能阻止其他页面清除旧部署的远端状态。
    }
  }
}

function replaceBinding(next: Binding | undefined) {
  const previous = active
  unsubscribeSession?.()
  active = next
  unsubscribeSession = next?.client.onChange(notify)
  previous?.client.dispose()
  notify()
}

export function bindHubHistoryResults(options: HubHistoryResultsBinding) {
  const next = createBinding(options)
  replaceBinding(next)
  return () => {
    if (next && active === next) {
      replaceBinding(undefined)
    }
  }
}

export function onHubHistoryResultsChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function withBinding<T>(run: (binding: Binding, scope: OwnResultsScope) => OwnResultsTask<T>): OwnResultsTask<T> {
  const binding = active
  const scope = binding?.client.scope()
  if (!binding || !scope) {
    return delivered(failure('UNAVAILABLE'))
  }
  const task = run(binding, scope)
  return {
    cancel: task.cancel,
    result: task.result.then(result => binding === active ? result : failure('CANCELLED')),
  }
}

export const hubHistoryResults = {
  available(): boolean {
    return active !== undefined && active.client.scope() !== undefined
  },
  scope(): OwnResultsScope | undefined {
    return active?.client.scope()
  },
  environment(): string | undefined {
    return active?.client.environment
  },
  createActionKey(): string | undefined {
    let key: string | undefined
    try {
      key = active?.createActionKey()
    }
    catch {
      return
    }
    return isActionKey(key) ? key : undefined
  },
  onChange(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  list(input?: OwnResultsListInput): OwnResultsTask<OwnResultsPage> {
    return withBinding((binding, scope) => binding.client.list(scope, input))
  },
  get(resultId: string): OwnResultsTask<OwnPrivateResult> {
    return withBinding((binding, scope) => binding.client.get(scope, resultId))
  },
  remove(resultId: string, expected: { readonly resultRevision: string, readonly actionKey: string }): OwnResultsTask<{ readonly resultId: string }> {
    return withBinding((binding, scope) => binding.client.remove(scope, resultId, expected))
  },
  publicationPreview(resultId: string): OwnResultsTask<OwnPublicationPreview> {
    return withBinding((binding, scope) => binding.client.publicationPreview(scope, resultId))
  },
  publish(resultId: string, expected: { readonly publicationRevision: string, readonly actionKey: string }): OwnResultsTask<OwnPublicationChange> {
    return withBinding((binding, scope) => binding.client.publish(scope, resultId, expected))
  },
  withdraw(resultId: string, expected: { readonly publicationRevision: string, readonly actionKey: string }): OwnResultsTask<OwnPublicationChange> {
    return withBinding((binding, scope) => binding.client.withdraw(scope, resultId, expected))
  },
  claimPreviews(resultId: string): OwnResultsTask<OwnClaimPreview> {
    // 认领预览的 POST 必须带规范动作键；池空时不发请求，显式不可用。
    let key: string | undefined
    try {
      key = active?.createActionKey()
    }
    catch {
      key = undefined
    }
    if (!isActionKey(key)) {
      return delivered(failure('UNAVAILABLE'))
    }
    return withBinding((binding, scope) => binding.client.claimPreviews(scope, resultId, key))
  },
  claim(resultId: string, expected: { readonly claimToken: string, readonly actionKey: string }): OwnResultsTask<OwnClaimApplied> {
    return withBinding((binding, scope) => binding.client.claim(scope, resultId, expected))
  },
  receipt(action: OwnReceiptAction, key: string): OwnResultsTask<OwnResultReceipt> {
    return withBinding((binding, scope) => binding.client.receipt(scope, action, key))
  },
}

export type HubHistoryResults = typeof hubHistoryResults

export type Cancelable<T> = HubTask<T>
