import type { CloudErrorCode, CloudRequestV1 } from '../../shared/cloud/index.ts'
import type { RankingPublicationStatus } from '../../src/features/ranking/index.ts'
import type { PublicationJournal, RankingPublicationCatalog } from '../../src/features/ranking/publication.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与历史和排行契约使用同一 Node 运行器。
import { test } from 'node:test'
import { createHistoryPublication } from '../../src/features/history/publication.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createRankingClient, RANKING_WINDOW_MS } from '../../src/features/ranking/index.ts'
import { createRankingPublication } from '../../src/features/ranking/publication.ts'
import { createSpeedTestHome } from '../../src/features/speed-test/home/session.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { catalog, historyRecord, item, NOW, RECORD_ID, TOKEN } from '../ranking-client/fixture.ts'

const registered: RankingPublicationCatalog = {
  getCombination(pair) {
    const combination = catalog.getCombination(pair)
    return combination && { ...combination, nodeLabel: '已登记节点' }
  },
}

const score = historyRecord()
const expiresAt = score.completedAt + RANKING_WINDOW_MS
const unlisted = { state: 'unpublished', revision: 0 } as const

function rig(options: { configured?: boolean, catalog?: RankingPublicationCatalog, emptyHistory?: boolean } = {}) {
  let now = NOW
  let failWrite = false
  let failRead = false
  let requestId = 0
  let journalData: unknown
  let disk: unknown = options.emptyHistory ? [] : [score]
  let remote: RankingPublicationStatus = unlisted
  let ownerVisible = true
  let sessionToken = TOKEN
  let beforeCall: ((request: CloudRequestV1) => Promise<unknown> | unknown) | undefined
  const journal: PublicationJournal = {
    read: () => journalData,
    write: (entries) => { journalData = structuredClone(entries) },
  }
  const calls: CloudRequestV1[] = []
  const session = { expiresAtMs: NOW + 2 * RANKING_WINDOW_MS, nickname: '测速用户001', canModerate: false }
  const success = (data: unknown) => ({ result: { ok: true, data, requestId: 'reply', serverTimeMs: now } })
  const failure = (code: CloudErrorCode, retryable = true) => ({
    result: { ok: false, error: { code, retryable }, requestId: 'reply', serverTimeMs: now },
  })
  function changeRemote(state: 'published' | 'withdrawn') {
    remote = { state, recordId: RECORD_ID, revision: remote.revision + 1, expiresAtMs: expiresAt }
    return success(remote)
  }

  const cloud = createWechatCloud({ enabled: options.configured !== false, env: 'injected' }, {
    cloud: {
      init() {},
      async callFunction({ data: { precisionBusinessRequest: request } }) {
        calls.push(request)
        const override = await beforeCall?.(request)
        if (override !== undefined) {
          return override
        }
        switch (request.op) {
          case 'identity.open': return success({ ...session, sessionToken })
          case 'identity.session': return success(session)
          case 'ranking.status': return success(ownerVisible ? remote : unlisted)
          case 'ranking.publish': return changeRemote('published')
          case 'ranking.withdraw': return changeRemote('withdrawn')
          default: throw new Error('unexpected call')
        }
      },
    },
  })
  const client = createRankingClient(cloud, () => now)
  const identity = createIdentityClient(cloud, () => now)

  function open() {
    const publication = createRankingPublication({
      client,
      identity,
      catalog: options.catalog ?? registered,
      configured: options.configured,
      createRequestId: () => `mutation-${++requestId}`,
      journal,
    })
    const integration = createHistoryPublication({
      read() {
        if (failRead) {
          throw new Error('读取错误')
        }
        return disk
      },
      write(records) {
        if (failWrite) {
          throw new Error('写入错误')
        }
        disk = structuredClone(records)
      },
    }, publication)
    return { publication, ...integration }
  }

  return {
    ...open(),
    calls,
    identity,
    success,
    failure,
    changeRemote,
    open,
    setNow: (value: number) => { now = value },
    setBeforeCall: (handler: typeof beforeCall) => { beforeCall = handler },
    setFailWrite: (value: boolean) => { failWrite = value },
    setFailRead: (value: boolean) => { failRead = value },
    setOwnerVisible: (value: boolean) => { ownerVisible = value },
    setSessionToken: (value: string) => { sessionToken = value },
    writes: () => calls.filter(call => call.op === 'ranking.publish' || call.op === 'ranking.withdraw'),
  }
}

type Rig = ReturnType<typeof rig>

async function waitForPrompt(model: Rig['identity']) {
  if (model.getSnapshot().prompt) {
    return
  }
  await new Promise<void>((resolve) => {
    const unsubscribe = model.subscribe(({ prompt }) => {
      if (prompt) {
        unsubscribe()
        resolve()
      }
    })
  })
}

async function signIn(model: Rig) {
  const pending = model.identity.ensureSession('publish-score')
  await waitForPrompt(model.identity)
  await model.identity.login()
  assert.deepEqual(await pending, { status: 'confirm-again' })
}

test('跨设备撤回无需本机历史，未知结果经再次确认才复用已确认版本和幂等参数', async () => {
  const model = rig({ emptyHistory: true })
  const owned = { ...item(), mine: true, mineRevision: 1 } as const
  assert.equal(model.publication.createListWithdrawal(owned, TOKEN), undefined)
  await signIn(model)
  assert.equal(model.publication.createListWithdrawal(item(), TOKEN), undefined)
  assert.equal(model.publication.createListWithdrawal({ ...owned, mineRevision: undefined }, TOKEN), undefined)
  model.changeRemote('published')

  const flow = model.publication.createListWithdrawal(owned, TOKEN)
  assert.ok(flow)
  assert.deepEqual(model.writes(), [])
  model.setBeforeCall((request) => {
    if (request.op === 'ranking.withdraw') {
      model.changeRemote('withdrawn')
      throw new Error('回执丢失')
    }
  })
  assert.deepEqual(await flow.confirm(), { status: 'unknown' })
  assert.equal(model.writes().length, 1)
  model.setBeforeCall(request => request.op === 'ranking.withdraw'
    ? model.success({ state: 'withdrawn', recordId: RECORD_ID, expiresAtMs: expiresAt, revision: 2 })
    : undefined)
  assert.deepEqual(await flow.confirm(), {
    status: 'complete',
    publication: { state: 'withdrawn', recordId: RECORD_ID, expiresAtMs: expiresAt, revision: 2 },
  })
  assert.equal(model.writes().length, 2)
  assert.deepEqual(model.writes()[0], model.writes()[1])
  assert.deepEqual(model.writes()[0].input, { recordId: RECORD_ID, expectedRevision: 1 })
  assert.ok(!model.calls.some(call => call.op === 'ranking.status'))
})

test('已打开的本人撤回确认遇到版本冲突或会话切换后失效', async () => {
  const model = rig()
  await signIn(model)
  const owned = { ...item(), mine: true, mineRevision: 1 } as const
  const conflicted = model.publication.createListWithdrawal(owned, TOKEN)
  assert.ok(conflicted)
  model.setBeforeCall(request => request.op === 'ranking.withdraw' ? model.failure('CONFLICT', false) : undefined)
  assert.deepEqual(await conflicted.confirm(), { status: 'stale' })
  assert.deepEqual(await conflicted.confirm(), { status: 'stale' })
  assert.equal(model.writes().length, 1)

  const replacement = model.publication.createListWithdrawal({ ...owned, mineRevision: 3 }, TOKEN)
  assert.ok(replacement)
  model.identity.invalidateSession(TOKEN)
  model.setSessionToken('new-session')
  await signIn(model)
  assert.deepEqual(await replacement.confirm(), { status: 'stale' })
  assert.equal(model.writes().length, 1)
})

test('本机预览打开后切换会话，必须在新会话再次确认', async () => {
  const model = rig()
  await signIn(model)
  const flow = model.publication.createConfirmation(score, 'publish-score')
  model.identity.invalidateSession(TOKEN)
  model.setSessionToken('new-session')
  await signIn(model)

  assert.deepEqual(await flow.confirm(), { status: 'confirm-again' })
  assert.deepEqual(model.writes(), [])
  assert.deepEqual(await flow.confirm(), { status: 'complete' })
  assert.equal(model.writes()[0].sessionToken, 'new-session')
})

test('公开预览只含允许的成绩字段，取消、登录和回页复验都不提交', async () => {
  const model = rig()
  const privateScore = {
    ...score,
    publicIp: '192.0.2.1',
    localIp: '192.168.0.1',
    diagnostics: { bytes: 42, trace: 'private' },
  }
  const view = model.publication.getSnapshot(privateScore)
  const preview = view.preview
  assert.ok(preview)
  assert.equal(preview.source, 'userShared')
  assert.equal(preview.nodeLabel, '已登记节点')
  assert.equal(preview.expiresAtMs, expiresAt)
  const flow = model.publication.createConfirmation(privateScore, 'publish-score', { resultSaved: true })
  assert.deepEqual(model.calls, [])

  const cancelled = flow.confirm()
  await waitForPrompt(model.identity)
  assert.equal(flow.prompt(model.identity.getSnapshot())?.action, 'publish-score')
  flow.cancelLogin()
  assert.deepEqual(await cancelled, { status: 'cancelled' })
  assert.deepEqual(model.calls, [])

  const first = flow.confirm()
  await waitForPrompt(model.identity)
  const otherPage = model.publication.createConfirmation(score, 'publish-score')
  assert.equal(otherPage.prompt(model.identity.getSnapshot()), null)
  otherPage.dispose()
  await flow.login()
  assert.deepEqual(await first, { status: 'confirm-again' })
  assert.deepEqual(model.calls.map(call => call.op), ['identity.open', 'ranking.status'])
  assert.deepEqual(await flow.confirm(), { status: 'complete' })
  assert.deepEqual(model.writes()[0]?.input, {
    scoreReport: preview.report,
    expectedRevision: 0,
  })
  assert.deepEqual(Object.keys(preview.report).sort(), [
    'downloadBps',
    'finishedAtMs',
    'latencyMs',
    'methodId',
    'networkType',
    'nodeId',
    'roundId',
    'uploadBps',
    'v',
  ])
  assert.deepEqual(await model.history.getPublication(score), { status: 'ready', value: { status: 'published', expiresAt } })
})

test('缺配置、旧记录和未知口径保留本机，登录返回时到截止也不提交', async () => {
  const unavailable = rig({ configured: false })
  assert.equal(unavailable.publication.getSnapshot(score).eligibility, 'not-configured')
  assert.deepEqual(await unavailable.publication.createConfirmation(score, 'publish-score').confirm(), { status: 'not-configured' })

  const empty = rig({ catalog: { getCombination: () => undefined } })
  const old = historyRecord({ id: 'local-old', nodeId: undefined, methodId: undefined })
  assert.equal(empty.publication.getSnapshot(old).eligibility, 'invalid')
  assert.deepEqual(await empty.publication.createConfirmation(score, 'publish-score').confirm(), { status: 'invalid' })
  assert.deepEqual(await empty.history.getPublication(old), { status: 'ready', value: { status: 'private' } })
  assert.equal(await empty.history.deleteRecord(score.id, 'local'), 'deleted')
  assert.deepEqual(empty.calls, [])
  assert.deepEqual(unavailable.calls, [])

  const model = rig()
  const flow = model.publication.createConfirmation(score, 'publish-score')
  const pending = flow.confirm()
  await waitForPrompt(model.identity)
  model.setNow(expiresAt)
  await flow.login()
  assert.deepEqual(await pending, { status: 'expired' })
  assert.deepEqual(await flow.confirm(), { status: 'expired' })
  assert.deepEqual(model.writes(), [])
})

test('未知提交在跨页和重建后先查证，重复确认复用原始报告、版本与幂等参数', async () => {
  const model = rig()
  await signIn(model)
  model.setBeforeCall((request) => {
    if (request.op === 'ranking.publish' || (request.op === 'ranking.status' && model.writes().length)) {
      throw new Error('offline')
    }
  })
  const first = model.publication.createConfirmation(score, 'publish-score')
  assert.deepEqual(await first.confirm(), { status: 'unknown' })
  assert.equal(model.publication.getSnapshot(score).unknown, true)
  first.dispose()
  const restarted = model.open()
  assert.equal(restarted.publication.getSnapshot(score).unknown, true)
  const installedPreview = restarted.publication.getSnapshot({ ...score, uploadMbps: 34 }).preview
  assert.equal(installedPreview?.report.uploadBps, score.uploadMbps * 1_000_000)
  model.setBeforeCall(undefined)
  const retry = restarted.publication.createConfirmation(score, 'publish-score')
  assert.deepEqual(await retry.confirm(), { status: 'complete' })
  assert.deepEqual(model.writes(), [model.writes()[0], model.writes()[0]])
  assert.deepEqual(model.calls.slice(-2).map(call => call.op), ['ranking.status', 'ranking.publish'])
})

test('服务已写入但响应丢失时通过状态查证，版本冲突按新状态重新确认', async () => {
  const model = rig()
  await signIn(model)
  model.setBeforeCall((request) => {
    if (request.op === 'ranking.publish') {
      model.changeRemote('published')
      throw new Error('lost reply')
    }
  })
  assert.deepEqual(await model.publication.createConfirmation(score, 'publish-score').confirm(), { status: 'complete' })
  assert.deepEqual(model.calls.slice(-2).map(call => call.op), ['ranking.publish', 'ranking.status'])
  const flow = model.publication.createConfirmation(score, 'withdraw-score')
  model.setBeforeCall((request) => {
    if (request.op === 'ranking.withdraw' && model.writes().length === 2) {
      model.changeRemote('withdrawn')
      model.changeRemote('published')
      return model.failure('CONFLICT', false)
    }
  })
  assert.deepEqual(await flow.confirm(), { status: 'confirm-again' })
  assert.deepEqual(await flow.confirm(), { status: 'complete' })
  assert.deepEqual(model.writes().slice(1).map(call => call.input), [
    { recordId: RECORD_ID, expectedRevision: 1 },
    { recordId: RECORD_ID, expectedRevision: 3 },
  ])
  assert.notDeepEqual(model.writes()[1]?.mutation, model.writes()[2]?.mutation)
})

test('仍公开时历史 API 拒绝本机删除及旧绕过参数，公开期结束后可删除', async () => {
  const model = rig()
  await signIn(model)
  model.changeRemote('published')
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'withdraw-confirmation-required')
  assert.equal(await model.history.deleteRecord(score.id, 'local-only' as never), 'withdraw-confirmation-required')
  model.identity.invalidateSession(TOKEN)
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'withdraw-confirmation-required')
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  assert.equal(model.publication.getSnapshot(score).publication.status, 'published')
  assert.deepEqual(model.writes(), [])
  model.setNow(expiresAt)
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'deleted')
  assert.deepEqual(model.writes(), [])
})

test('状态查询失败保留本机，成功核对未公开后仍需明确确认删除', async () => {
  const model = rig()
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'publication-read-failed')
  const check = model.createDeleteCheck(score)
  const pending = check.confirm()
  await waitForPrompt(model.identity)
  await check.login()
  assert.deepEqual(await pending, { status: 'complete' })
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })

  model.setBeforeCall((request) => {
    if (request.op === 'ranking.status') {
      throw new Error('offline')
    }
  })
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'publication-read-failed')
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  model.setBeforeCall(undefined)
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'deleted')
  assert.deepEqual(model.writes(), [])
})

test('公开提交进行中及结果未知时并发删除被阻止，查到公开只允许确认撤回', async () => {
  const model = rig()
  await signIn(model)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  model.setBeforeCall(async (request) => {
    if (request.op === 'ranking.publish') {
      started.resolve()
      await release.promise
      throw new Error('offline')
    }
  })
  const pending = model.publication.createConfirmation(score, 'publish-score').confirm()
  await started.promise
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'busy')
  assert.equal(await model.history.deleteRecord(score.id, 'withdraw'), 'busy')
  release.resolve()
  assert.deepEqual(await pending, { status: 'unknown' })
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'publication-read-failed')
  assert.equal(await model.history.deleteRecord(score.id, 'local-only' as never), 'withdraw-confirmation-required')
  assert.deepEqual(await model.createDeleteCheck(score).confirm(), { status: 'unknown' })
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  model.changeRemote('published')
  assert.deepEqual(await model.createDeleteCheck(score).confirm(), { status: 'complete' })
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'withdraw-confirmation-required')
  assert.deepEqual(await model.createDeleteConfirmation(score).confirmDelete(), { result: { status: 'complete' }, deletion: 'deleted' })
})

test('查状态时切换账号使旧会话回执失效，其他账号也无法删除已知公开记录', async () => {
  const model = rig()
  await signIn(model)
  model.changeRemote('published')
  await model.history.getPublication(score)
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  model.setBeforeCall(async (request) => {
    if (request.op === 'ranking.status' && request.sessionToken === TOKEN) {
      started.resolve()
      await release.promise
      return model.success({ state: 'withdrawn', recordId: RECORD_ID, revision: 2, expiresAtMs: expiresAt })
    }
  })
  const pending = model.history.deleteRecord(score.id, 'local')
  await started.promise
  model.identity.invalidateSession(TOKEN)
  model.setOwnerVisible(false)
  model.setSessionToken('different-account')
  await signIn(model)
  release.resolve()
  assert.equal(await pending, 'publication-read-failed')
  assert.equal(model.publication.getSnapshot(score).publication.status, 'published')

  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'publication-read-failed')
  assert.deepEqual(await model.createDeleteCheck(score).confirm(), {
    status: 'failed',
    error: { code: 'NOT_FOUND', retryable: false },
  })
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  assert.deepEqual(model.writes(), [])
})

test('撤回与本机删除按顺序执行，并发被阻止，本机错误保留已核对撤回', async () => {
  const model = rig()
  await signIn(model)
  model.changeRemote('published')
  await model.history.getPublication(score)
  model.identity.invalidateSession(TOKEN)
  const flow = model.createDeleteConfirmation(score)

  const loginOnly = flow.confirmDelete()
  await waitForPrompt(model.identity)
  assert.equal(await model.history.deleteRecord(score.id, 'local'), 'busy')
  await flow.login()
  assert.deepEqual(await loginOnly, { result: { status: 'confirm-again' }, deletion: undefined })
  assert.deepEqual(model.writes(), [])

  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  model.setBeforeCall(async (request) => {
    if (request.op === 'ranking.withdraw') {
      started.resolve()
      await release.promise
    }
  })
  const current = {
    status: 'succeeded' as const,
    roundId: score.id,
    result: { ...score, nodeId: 'node-a', nodeLabel: '测试节点', methodId: 'method-wifi' },
  }
  const home = createSpeedTestHome({
    getState: () => current,
    subscribe: () => () => {},
    start: async () => current,
    cancel() {},
    onAppHide() {},
  }, model.history)
  let deleted = 0
  model.history.onDeleted(() => {
    deleted++
  })
  const pending = flow.confirmDelete()
  await started.promise
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  assert.deepEqual(await model.createDeleteConfirmation(score).confirmDelete(), { result: { status: 'busy' }, deletion: undefined })
  model.setFailRead(true)
  release.resolve()
  assert.deepEqual(await pending, { result: { status: 'complete' }, deletion: 'read-failed' })
  assert.equal(model.publication.getSnapshot(score).publication.status, 'withdrawn')
  assert.deepEqual(home.getSnapshot(), { state: current })
  assert.equal(deleted, 0)

  model.setFailRead(false)
  model.setFailWrite(true)
  assert.deepEqual(await flow.confirmDelete(), { result: { status: 'complete' }, deletion: 'write-failed' })
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  const reopened = model.open()
  assert.equal(reopened.publication.getSnapshot(score).publication.status, 'withdrawn')

  model.setFailWrite(false)
  assert.deepEqual(await flow.confirmDelete(), { result: { status: 'complete' }, deletion: 'deleted' })
  assert.deepEqual(model.writes().map(call => call.op), ['ranking.withdraw'])
  assert.deepEqual(home.getSnapshot(), { state: { status: 'idle' } })
  assert.equal(deleted, 1)
})

test('撤回失败和切换账号时保留本机，撤回结果未知时先查再重试同一操作', async () => {
  const model = rig()
  await signIn(model)
  model.changeRemote('published')
  await model.history.getPublication(score)
  model.setOwnerVisible(false)
  const flow = model.createDeleteConfirmation(score)
  assert.deepEqual(await flow.confirmDelete(), {
    result: { status: 'failed', error: { code: 'NOT_FOUND', retryable: false } },
    deletion: undefined,
  })
  assert.equal(model.publication.getSnapshot(score).publication.status, 'published')
  assert.equal(model.writes().length, 0)

  model.setOwnerVisible(true)
  model.setBeforeCall((request) => {
    if (request.op === 'ranking.withdraw') {
      return model.failure('UNAVAILABLE')
    }
  })
  assert.deepEqual(await flow.confirmDelete(), { result: { status: 'unknown' }, deletion: undefined })
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  model.setBeforeCall(undefined)
  assert.deepEqual(await flow.confirmDelete(), { result: { status: 'complete' }, deletion: 'deleted' })
  assert.deepEqual(model.writes(), [model.writes()[0], model.writes()[0]])
})

test('服务拒绝过期会话后回到原操作，重新登录不会重发或替换原请求', async () => {
  const model = rig()
  await signIn(model)
  const flow = model.publication.createConfirmation(score, 'publish-score')
  model.setBeforeCall((request) => {
    if (request.op === 'ranking.publish') {
      return model.failure('AUTH_REQUIRED', false)
    }
  })
  assert.deepEqual(await flow.confirm(), { status: 'failed', error: { code: 'AUTH_REQUIRED', retryable: false } })
  assert.equal(model.identity.currentCredential(), null)
  model.setBeforeCall(undefined)
  const reauth = flow.confirm()
  await waitForPrompt(model.identity)
  await flow.login()
  assert.deepEqual(await reauth, { status: 'confirm-again' })
  assert.equal(model.writes().length, 1)
  assert.deepEqual(await flow.confirm(), { status: 'complete' })
  assert.deepEqual(model.writes(), [model.writes()[0], model.writes()[0]])
})

test('登录期间公开期结束，复验后仍需再次确认本机删除', async () => {
  const model = rig()
  await signIn(model)
  model.changeRemote('published')
  await model.history.getPublication(score)
  model.identity.invalidateSession(TOKEN)

  const flow = model.createDeleteConfirmation(score)
  const pending = flow.confirmDelete()
  await waitForPrompt(model.identity)
  model.setNow(expiresAt)
  await flow.login()
  assert.deepEqual(await pending, { result: { status: 'confirm-again' }, deletion: undefined })
  assert.deepEqual(model.history.getRecord(score.id), { status: 'ready', value: score })
  assert.deepEqual(await flow.confirmDelete(), { result: { status: 'complete' }, deletion: 'deleted' })
  assert.deepEqual(model.writes(), [])
})
