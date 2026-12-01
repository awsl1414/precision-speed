import type { OwnResultsScope } from '../../src/features/history/hub-results-client.ts'
import type { HubHttpResponse } from '../../src/platform/hub/transport.ts'
import { bindHubHistoryResults } from '../../src/features/history/hub-results-runtime.ts'

// 只在测试编译产物里安装合成绑定；固定发行装配不会引用本文件，历史页保持闭锁。
export const historyFixtureResultId = 'd0000000-0000-4000-8000-000000000003'
export const historyFixtureActionKey = 'd0000000-0000-4000-8000-000000000002'
export const historyFixtureClaimKey = 'd0000000-0000-4000-8000-000000000004'
export const historyFixtureMember = 'aabbccdd-1234-4321-a123-000000000001'

export interface HistoryFixtureHost {
  readonly request: (channel: string, request: unknown) => Promise<HubHttpResponse>
  readonly cancel: (channel: string) => void
  readonly readSession: () => void
  readonly expose: (control: Record<string, unknown>) => void
  readonly forbidden: () => never
}

export function installHistoryFixture(host: HistoryFixtureHost) {
  const origin = 'https://fixture.invalid'
  const environment = 'fixture'
  const credentialInstance = {}
  const listeners = new Set<() => void>()
  let keys = 0

  function make(patch: Partial<OwnResultsScope> = {}): OwnResultsScope {
    return Object.freeze({
      deployment: environment,
      apiTarget: 'fixture-target',
      appId: '00000000-0000-4000-8000-000000000001',
      subjectId: historyFixtureMember,
      credentialInstance,
      continuity: credentialInstance,
      claim: false,
      ...patch,
    })
  }

  let scope: OwnResultsScope | undefined = make()

  function notify() {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  function bind(app = 'ps-a') {
    return bindHubHistoryResults({
      origin,
      app,
      environment,
      // 每次签发都换一枚规范小写 UUID v4，模拟宿主安全随机源。
      createActionKey: () => {
        const key = [historyFixtureActionKey, historyFixtureClaimKey][keys % 2]
        keys++
        return key
      },
      session: {
        current() {
          host.readSession()
          return scope
        },
        onChange(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        requestOnce(expected, request) {
          if (expected !== scope) {
            return host.forbidden()
          }
          return {
            result: host.request('results', request).then(response => JSON.parse(JSON.stringify(response)) as HubHttpResponse),
            cancel: () => host.cancel('results'),
          }
        },
      },
    })
  }

  function change(patch: Partial<OwnResultsScope> = {}) {
    scope = make(patch)
    notify()
  }

  function switchAccount(subjectId: string) {
    scope = make({ subjectId, credentialInstance: {}, continuity: {} })
    notify()
  }

  function allowClaim() {
    scope = scope ? make({ ...scope, claim: true }) : scope
    notify()
  }

  function revoke() {
    scope = undefined
    notify()
  }

  const unbind = bind()
  host.expose({ change, switchAccount, allowClaim, revoke, unbind, bind })
}
