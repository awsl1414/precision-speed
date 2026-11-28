import type { RankingReleaseRegistration } from '../../server/adapters/cloudbase/business/ranking-release.ts'
import type { RankingRouteData } from '../../server/adapters/cloudbase/business/ranking.ts'
import type { IdentityPort, TrustedIdentityContext } from '../../server/modules/identity/index.ts'
import type { RankCompareData, RankListData, RankStatusData, ScoreReportV1 } from '../../server/modules/ranking/index.ts'
import type { CloudFailureV1, CloudResponseV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 局部验收沿用排行领域的 Node 内置测试运行器。
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createBusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import { createCloudbaseRankingService } from '../../server/adapters/cloudbase/business/ranking-assembly.ts'
import { buildRankingManifest, rankingReleases, readRankingReleaseCatalog, selectRankingRelease } from '../../server/adapters/cloudbase/business/ranking-release.ts'
import { cloudbaseScoreClaimTransaction, createCloudbaseRankingStore } from '../../server/adapters/cloudbase/business/ranking-store.ts'
import { openSampleRevision, prepareScoreClaim, rankingWindowMs, scoreKeyFor, validateScoreReport } from '../../server/modules/ranking/index.ts'
import { alice, bob, guest, report, scope, startMs } from '../ranking/fixture.ts'
import { transportManifest } from '../speed-test-http/fixture.ts'
import { fakeCloudbase } from './database.ts'

const manifest = transportManifest()
const node = manifest.nodes[0]
const pair = { nodeId: node.nodeId, methodId: node.profiles.wifi.methodId }
const activeRateBounds = Object.values(node.profiles).map(({ methodId }) => ({
  nodeId: node.nodeId,
  methodId,
  maxDownloadBps: 100_000,
  maxUploadBps: 50_000,
}))
const release = {
  revision: 'signed-shape-test',
  kind: 'release',
  transportManifest: manifest,
  activeRateBounds,
  retiredCombinations: [],
  deviceModels: ['示例设备'],
} satisfies RankingReleaseRegistration

const retiredRelease = {
  ...release,
  revision: 'retired-shape-test',
  transportManifest: { ...manifest, nodes: [] },
  activeRateBounds: [],
  retiredCombinations: activeRateBounds.map(entry => ({
    ...entry,
    nodeLabel: node.label,
    networkTypes: entry.methodId === pair.methodId ? ['wifi'] : ['4g'],
  })),
} satisfies RankingReleaseRegistration

function score(id: number, override: Partial<ScoreReportV1> = {}) {
  return report(id, { ...pair, ...override })
}

function assertData<Data extends RankingRouteData>(response: CloudResponseV1<unknown>): Data {
  assert.ok(response.ok, JSON.stringify(response))
  return response.data as Data
}

function assertError(response: CloudResponseV1<unknown>, code: CloudFailureV1['error']['code']) {
  assert.ok(!response.ok, JSON.stringify(response))
  assert.equal(response.error.code, code)
  assert.equal(response.error.retryable, code === 'UNAVAILABLE' || code === 'RATE_LIMITED')
  return response.error
}

function fixture(environment: NodeJS.ProcessEnv = {}) {
  let time = startMs
  const fake = fakeCloudbase()
  const getDatabase = () => fake.database
  function runTransaction<Data>(work: Parameters<typeof fake.database.runTransaction<Data>>[0]) {
    return fake.database.runTransaction(work, 3)
  }
  const identity: IdentityPort = {
    async authenticate(context, token) {
      return token && context.openId === `${token}-wx`
        ? { ok: true, data: { userId: `${token}-internal-owner`, nickname: token, expiresAtMs: time + rankingWindowMs, canModerate: false } }
        : { ok: false, code: 'AUTH_REQUIRED' }
    },
    open: () => assert.fail('排行请求无需开启会话'),
    close: () => assert.fail('排行请求无需关闭会话'),
    requireMaintainer: () => assert.fail('排行请求无需维护角色'),
  }
  const dependencies = {
    scope,
    getDatabase,
    runTransaction,
    identityHashKey: new Uint8Array(32).fill(23),
    identity,
    now: () => time,
    releases: [...rankingReleases, release, retiredRelease],
  }
  const configuration = {
    SCORE_CATALOG_REVISION: release.revision,
    CURSOR_SIGNING_KEY: Buffer.alloc(32, 19).toString('base64url'),
    RANKING_PUBLICATION_LIMIT: '300',
    RANKING_PUBLICATION_WINDOW_SECONDS: '60',
    RANKING_COMPARISON_LIMIT: '2',
    RANKING_COMPARISON_WINDOW_SECONDS: '60',
    RANKING_MAX_SAMPLES: '500',
    ...environment,
  }

  function assemble(overrides: NodeJS.ProcessEnv = {}) {
    const ranking = createCloudbaseRankingService({ ...dependencies, environment: { ...configuration, ...overrides } })
    function hostContext({ appId, environmentId, openId }: TrustedIdentityContext, source = 'wx_client') {
      return { APPID: appId, ENV: environmentId, SOURCE: source, OPENID: openId }
    }
    let context = hostContext(alice)
    let rankingRequests = 0
    const handler = createBusinessHandler({
      ...scope,
      identity,
      now: dependencies.now,
      readWechatContext: () => context,
      rankingForRequest: () => {
        rankingRequests++
        return ranking
      },
    })
    function invoke(event: unknown, trustedContext: TrustedIdentityContext = alice, source?: string) {
      context = hostContext(trustedContext, source)
      return handler(event)
    }
    return {
      invoke,
      ranking,
      get rankingRequests() { return rankingRequests },
    }
  }

  function publish(scoreReport: ScoreReportV1, requestId: string, expectedRevision = 0, sessionToken = 'alice') {
    return { v: 1, op: 'ranking.publish', input: { scoreReport, expectedRevision }, sessionToken, mutation: { requestId, startedAtMs: time } }
  }
  function withdraw(recordId: string, requestId: string, expectedRevision = 1) {
    return { v: 1, op: 'ranking.withdraw', input: { recordId, expectedRevision }, sessionToken: 'alice', mutation: { requestId, startedAtMs: time } }
  }
  return {
    fake,
    assemble,
    publish,
    withdraw,
    setTime: (next: number) => { time = next },
    store: createCloudbaseRankingStore({ ...dependencies, publicationLimit: { max: 300, windowMs: 60_000 }, maxSamples: 500 }),
    runTransaction,
  }
}

function list(input: Record<string, unknown> = {}, sessionToken?: string) {
  return { v: 1, op: 'ranking.list', input, ...(sessionToken ? { sessionToken } : {}) }
}

function compare(scoreReport: ScoreReportV1) {
  return { v: 1, op: 'ranking.compare', input: { scoreReport } }
}

function status(roundId: string, sessionToken = 'alice') {
  return { v: 1, op: 'ranking.status', input: { roundId }, sessionToken }
}

test('五项操作复用 V1 信封和领域校验，身份只取可信上下文', async () => {
  const { assemble, publish, withdraw, fake } = fixture()
  const endpoint = assemble()
  const { invoke } = endpoint
  const scoreReport = score(1)
  const recordId = scoreKeyFor(scope, scoreReport.roundId)
  const posting = publish(scoreReport, 'client-key')
  assertError(await invoke({ ...list(), v: 2 }), 'UNSUPPORTED_VERSION')
  assertError(await invoke({ ...list(), OPENID: alice.openId }, { ...alice, environmentId: 'other' }), 'FORBIDDEN')
  assertError(await invoke({ ...list(), SOURCE: 'wx_client' }, alice, 'wx_devtools'), 'FORBIDDEN')
  assertError(await invoke({ ...list(), op: 'ranking.unknown' }), 'BAD_REQUEST')
  assert.equal(endpoint.rankingRequests, 0)
  assertError(await invoke({ ...posting, OPENID: alice.openId }, bob), 'AUTH_REQUIRED')
  assert.deepEqual(assertError(await invoke(list({ limit: '1' })), 'BAD_REQUEST').issues, [{ field: 'limit', reason: 'invalid_limit' }])
  assertError(await invoke(list({ checkRecordIds: [recordId, true] })), 'BAD_REQUEST')
  assertError(await invoke({ ...list(), mutation: posting.mutation }), 'BAD_REQUEST')
  assertError(await invoke({ ...compare(scoreReport), mutation: posting.mutation }), 'BAD_REQUEST')
  assertError(await invoke(compare({ ...scoreReport, downloadBps: Infinity })), 'INVALID_SCORE')
  assertError(await invoke(compare({ ...scoreReport, finishedAtMs: startMs - rankingWindowMs })), 'SCORE_EXPIRED')
  assertError(await invoke(status('round-from-other-source')), 'BAD_REQUEST')
  assertError(await invoke({ ...status(scoreReport.roundId), mutation: posting.mutation }), 'BAD_REQUEST')
  assertError(await invoke(status(scoreReport.roundId, 'unknown')), 'AUTH_REQUIRED')
  assertError(await invoke({ ...posting, input: { scoreReport, expectedRevision: 1.5 } }), 'BAD_REQUEST')
  assertError(await invoke({ ...posting, mutation: { ...posting.mutation, requestId: ' bad ' } }), 'BAD_REQUEST')
  assertError(await invoke({ ...posting, mutation: { ...posting.mutation, startedAtMs: startMs - rankingWindowMs } }), 'REQUEST_EXPIRED')
  assertError(await invoke(withdraw('bad-id', 'bad-request')), 'BAD_REQUEST')
  assertError(await invoke({ ...withdraw(recordId, 'missing'), mutation: undefined }), 'BAD_REQUEST')
  const { mutation: _mutation, ...withoutMutation } = posting
  assertError(await invoke(withoutMutation), 'BAD_REQUEST')
  assert.equal(fake.documents.size, 0)

  const response = await invoke(posting)
  assert.notEqual(response.requestId, posting.mutation.requestId)
  assert.equal(response.serverTimeMs, startMs)
  assert.deepEqual(assertData<RankStatusData>(response), {
    state: 'published',
    recordId,
    revision: 1,
    expiresAtMs: scoreReport.finishedAtMs + rankingWindowMs,
  })
  const ownPage = assertData<RankListData>(await invoke(list({}, 'alice')))
  assert.equal(ownPage.items[0].mine, true)
  assert.equal(ownPage.items[0].mineRevision, undefined)
  const ownerProjection = assertData<RankListData>(await invoke(list({ includeMineRevision: true }, 'alice')))
  assert.deepEqual(ownerProjection.items, [{ ...ownPage.items[0], mineRevision: 1 }])
  assert.deepEqual(assertData<RankListData>(await invoke(list({ includeMineRevision: true }, 'bob'), bob)).items, [
    Object.fromEntries(Object.entries(ownPage.items[0]).filter(([key]) => key !== 'mine')),
  ])
  for (const token of [undefined, 'unknown', 'bob']) {
    const { items } = assertData<RankListData>(await invoke({ ...list({ includeMineRevision: true }, token), OPENID: alice.openId }))
    assert.ok(!Object.hasOwn(items[0], 'mine'))
    assert.ok(!Object.hasOwn(items[0], 'mineRevision'))
    for (const field of ['roundId', 'ownerId', 'publicIp', 'localIp']) {
      assert.ok(!Object.hasOwn(items[0], field))
      assert.ok(!Object.hasOwn(ownerProjection.items[0], field))
    }
  }
  assert.deepEqual(assertData(await invoke(status(scoreReport.roundId, 'bob'), bob)), { state: 'unpublished', revision: 0 })
  assertError(await invoke({ ...withdraw(recordId, 'other-owner'), sessionToken: 'bob' }, bob), 'NOT_FOUND')
  assert.equal(assertData<RankStatusData>(await invoke(status(scoreReport.roundId))).state, 'published')
  assert.deepEqual(fake.writes.find(({ collection }) => collection === 'rank_records')?.data.downloadBps, { $numberDouble: '1000' })
  assert.deepEqual(fake.writes.find(({ collection }) => collection === 'rank_records')?.data.latencyMs, { $numberDouble: '12.3456789' })
  const remote = withdraw(recordId, 'cross-device', ownerProjection.items[0].mineRevision)
  assert.equal(assertData<RankStatusData>(await invoke(remote)).state, 'withdrawn')
  assert.equal(assertData<RankStatusData>(await invoke(publish(scoreReport, 'republish', 2))).revision, 3)
  assertError(await invoke(withdraw(recordId, 'stale-confirmation', 1)), 'CONFLICT')
  assert.equal(assertData<RankStatusData>(await invoke(status(scoreReport.roundId))).state, 'published')
})

test('发布导出从同一包内登记产生云端修订和 VITE 清单，无效修订不产生发布输入', () => {
  const command = fileURLToPath(new URL('../../server/adapters/cloudbase/business/export-ranking-release.mjs', import.meta.url))
  const revision = 'precision-speed-empty-v1'
  const run = (value: string) => spawnSync(process.execPath, [command, value], { encoding: 'utf8' })
  const selected = selectRankingRelease(revision)
  const result = run(revision)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), {
    SCORE_CATALOG_REVISION: selected.catalog.revision,
    VITE_PRECISION_SPEED_TEST_MANIFEST: JSON.stringify(buildRankingManifest(selected)),
  })
  for (const invalid of ['', release.revision, 'unregistered-private-value']) {
    const failed = run(invalid)
    assert.equal(failed.status, 1)
    assert.equal(failed.stdout, '')
    assert.equal(failed.stderr, '排行发布登记无效或未收录\n')
  }
})

test('小程序只使用与发布清单匹配的已签收排行登记', () => {
  const select = (revision: string) => selectRankingRelease(revision, [release])
  const manifest = buildRankingManifest(select(release.revision))
  const catalog = readRankingReleaseCatalog(JSON.stringify(manifest, null, 2), select)
  assert.equal(catalog?.getCombination(score(1))?.acceptsReports, true)
  assert.equal(readRankingReleaseCatalog(JSON.stringify(release.transportManifest), select), undefined)
  assert.equal(readRankingReleaseCatalog(JSON.stringify({ ...manifest, nodes: [] }), select), undefined)
  assert.equal(readRankingReleaseCatalog(JSON.stringify({ ...manifest, rankingRevision: 'unknown' }), select), undefined)
})

test('提交失败回滚配额、登记、记录、区间、版本和回执，结果未知时重放读当前状态', async () => {
  const { assemble, publish, withdraw, fake } = fixture({ RANKING_PUBLICATION_LIMIT: '2' })
  const { invoke } = assemble()
  const scoreReport = score(2)
  const posting = publish(scoreReport, 'publish-first')
  const id = scoreKeyFor(scope, scoreReport.roundId)
  fake.hooks.afterWrite = (collection) => {
    if (collection === 'mutation_receipts') {
      throw new Error('raw SDK error and private payload')
    }
  }
  const failure = await invoke(posting)
  assert.deepEqual(assertError(failure, 'UNAVAILABLE'), { code: 'UNAVAILABLE', retryable: true })
  assert.equal(fake.documents.size, 0)
  fake.hooks.afterWrite = undefined
  fake.hooks.afterCommit = () => {
    fake.hooks.afterCommit = undefined
    throw new Error('response lost after commit')
  }
  assertError(await invoke(posting), 'UNAVAILABLE')
  assert.equal(fake.documents.size, 6)
  assert.equal(assertData<RankStatusData>(await invoke(posting)).revision, 1)
  assertError(await invoke({ ...posting, input: { ...posting.input, expectedRevision: 1 } }), 'CONFLICT')
  assertError(await invoke(publish({ ...scoreReport, downloadBps: 1500 }, 'changed-score')), 'INVALID_SCORE')
  assertError(await invoke(publish(scoreReport, 'different-owner', 0, 'bob'), bob), 'INVALID_SCORE')
  const withdrawing = withdraw(id, 'withdraw-first')
  const beforeWithdraw = new Map(fake.documents)
  fake.hooks.afterWrite = (collection) => {
    if (collection === 'rank_clocks') {
      throw new Error('failed to update sample revision')
    }
  }
  assertError(await invoke(withdrawing), 'UNAVAILABLE')
  assert.deepEqual(fake.documents, beforeWithdraw)
  fake.hooks.afterWrite = undefined
  assert.equal(assertData<RankStatusData>(await invoke(withdrawing)).revision, 2)
  assert.equal(assertData<RankStatusData>(await invoke(posting)).state, 'withdrawn')
  assert.equal(assertData<RankStatusData>(await invoke(publish(scoreReport, 'reopen', 2))).revision, 3)
  assertError(await invoke(publish(score(3), 'publication-limit')), 'RATE_LIMITED')
  assert.deepEqual(fake.collectionRows('rank_intervals').map(row => [row.fromRevision, row.toRevision]), [[1, 2], [3, openSampleRevision]])
  assert.equal(fake.collectionRows('score_claims').length, 1)
  assert.equal(fake.collectionRows('rank_rate_limits')[0].used, 2)
})

test('用同一数据库的不同实例同时重放、推进组合时钟和保护配额', async () => {
  const { assemble, publish, fake } = fixture({ RANKING_PUBLICATION_LIMIT: '2' })
  const left = assemble()
  const right = assemble()
  const posting = publish(score(1), 'duplicate-publish')
  const results = await Promise.all([left.invoke(posting), right.invoke(posting)])
  assert.ok(results.every(response => assertData<RankStatusData>(response).revision === 1))
  const [first, second] = await Promise.all([left.invoke(publish(score(2), 'left')), right.invoke(publish(score(3), 'right'))])
  assert.equal(Number(first.ok) + Number(second.ok), 1)
  const denied = first.ok ? second : first
  assertError(denied, 'RATE_LIMITED')
  assert.ok(fake.calls.conflicts >= 2)
  assert.deepEqual(fake.collectionRows('rank_intervals').map(row => row.fromRevision), [1, 2])
  assert.equal(fake.collectionRows('rank_records').length, 2)
  assert.equal(fake.collectionRows('mutation_receipts').length, 2)
  assert.equal(fake.collectionRows('score_claims').length, 2)
})

test('对比的限额在多实例并发时生效，并绑定可信微信账号和固定时段', async () => {
  const { assemble, fake, setTime } = fixture({ RANKING_COMPARISON_LIMIT: '1' })
  const left = assemble()
  const right = assemble()
  const request = compare(score(1))
  const responses = await Promise.all([
    left.invoke({ ...request, OPENID: bob.openId }, alice),
    right.invoke({ ...request, OPENID: 'spoofed' }, alice),
  ])
  assert.equal(responses.filter(response => response.ok).length, 1)
  assertError(responses.find(response => !response.ok)!, 'RATE_LIMITED')
  assertData(await right.invoke(request, bob))
  setTime(startMs + 60_000)
  assertData(await right.invoke(request, alice))
  assert.equal(fake.collectionRows('rank_rate_limits').length, 3)
  assert.equal(fake.documents.size, 3)
})

test('比较严格按区间、分值、窗口和组合聚合，撤回后可用旧版本复算', async () => {
  const { assemble, publish, withdraw, fake, setTime } = fixture()
  const { invoke, ranking } = assemble()
  const other = assemble()
  const target = score(1, { downloadBps: 1000.005, uploadBps: 1000.005 })
  assert.deepEqual(assertData<RankCompareData>(await invoke(compare(target), bob)), {
    ...pair,
    asOfMs: startMs,
    sampleRevision: 0,
    sampleCount: 0,
    downloadBelowCount: 0,
    uploadBelowCount: 0,
    downloadPercentile: null,
    uploadPercentile: null,
  })
  assertData(await invoke(publish(target, 'target')))
  for (let id = 2; id < 22; id++) {
    const rates = id < 12 ? { downloadBps: 1000.004, uploadBps: 1000.005 } : { downloadBps: 1000.005, uploadBps: 1000.004 }
    assertData(await invoke(publish(score(id, rates), `p-${id}`)))
  }
  assertData(await invoke(publish(score(23, { methodId: node.profiles.conservative.methodId, networkType: '4g' }), 'other-pair')))
  assertData(await invoke(publish(score(24, { finishedAtMs: startMs - rankingWindowMs + 1 }), 'expires-at-next-tick')))
  const expected = { ...pair, sampleRevision: 22, sampleCount: 20, downloadBelowCount: 10, uploadBelowCount: 10, downloadPercentile: 50, uploadPercentile: 50, asOfMs: startMs + 1 }
  const previousComparison = fake.calls.aggregates
  const totalRows = fake.documents.size
  assert.equal(totalRows, 23 * 4 + 2 + 2)
  const { invoke: limitedBudget } = assemble({ RANKING_MAX_SAMPLES: '20' })
  assertError(await limitedBudget(compare(target), guest), 'UNAVAILABLE')
  assert.equal(fake.calls.aggregates, previousComparison + 1)
  const claimId = scoreKeyFor(scope, score(2).roundId)
  setTime(startMs + 1)
  assert.equal(assertData<RankStatusData>(await other.invoke(withdraw(claimId, 'withdraw-a-sample'))).state, 'withdrawn')
  const basis = { asOfMs: startMs + 1, sampleRevision: 22 }
  assert.deepEqual(await ranking.recalculateComparison(target, basis), expected)
  const current = assertData<RankCompareData>(await invoke(compare(target), guest))
  assert.equal(current.sampleRevision, 23)
  assert.equal(current.sampleCount, 19)
  assert.equal(current.uploadBelowCount, 10)
  assert.equal(current.downloadBelowCount, 9)
  assert.equal(current.downloadPercentile, null)
  assertError(await other.invoke({ ...compare(target), OPENID: bob.openId }, guest), 'RATE_LIMITED')
  assert.ok(!JSON.stringify(fake.collectionRows('rank_rate_limits')).includes('alice-wx'))
  assert.ok(fake.collectionRows('rank_rate_limits').every(row => !Object.hasOwn(row, 'downloadBps')))
})

test('候选扫描跨数据库批次保留三字段稳定顺序和首屏锚点', async () => {
  const { assemble, fake, store, publish, withdraw, setTime } = fixture()
  const { invoke } = assemble()
  const expected: { id: string, finishedAtMs: number, publishedAtMs: number }[] = []
  for (let index = 1; index <= 121; index++) {
    const publishedAtMs = startMs + (index <= 55 ? 0 : 1)
    const finishedAtMs = startMs - (index <= 110 ? 100 : 200)
    setTime(publishedAtMs)
    const result = assertData<RankStatusData>(await invoke(publish(score(index, { finishedAtMs }), `list-${index}`)))
    assert.ok(result.recordId)
    expected.push({ id: result.recordId, finishedAtMs, publishedAtMs })
  }
  expected.sort((a, b) => b.finishedAtMs - a.finishedAtMs || b.publishedAtMs - a.publishedAtMs || (a.id > b.id ? -1 : 1))
  const firstPageAsOfMs = startMs + 1
  const scan = await store.scanRankCandidates({ firstPageAsOfMs, after: null, limit: 114 })
  assert.equal(scan.hasMore, true)
  assert.deepEqual(scan.candidates.map(item => item.recordId), expected.slice(0, 114).map(({ id }) => id))
  assert.deepEqual(fake.reads.slice(-2).map(query => query.limit), [100, 15])
  const firstPage = assertData<RankListData>(await invoke(list({ limit: 50 }, 'alice')))
  assert.deepEqual(firstPage.items.map(item => item.recordId), expected.slice(0, 50).map(({ id }) => id))
  assert.ok(firstPage.nextCursor)
  assertError(await invoke(list({ cursor: firstPage.nextCursor })), 'CURSOR_INVALID')
  const withdrawn = expected[0]
  setTime(startMs + 2)
  assertData(await invoke(withdraw(withdrawn.id, 'remove-head')))
  assertData(await invoke(publish(score(122, { finishedAtMs: startMs - 101 }), 'too-new-for-anchor')))
  const second = assertData<RankListData>(await invoke(list({ limit: 50, cursor: firstPage.nextCursor, checkRecordIds: [withdrawn.id] }, 'alice')))
  assert.deepEqual(second.unavailableRecordIds, [withdrawn.id])
  assert.deepEqual(second.items.map(item => item.recordId), expected.slice(50, 100).map(({ id }) => id))
  assert.ok(second.nextCursor)
  const last = assertData<RankListData>(await invoke(list({ limit: 50, cursor: second.nextCursor }, 'alice')))
  assert.equal(last.nextCursor, null)
  assert.deepEqual(last.items.map(item => item.recordId), expected.slice(100).map(({ id }) => id))
  const lookup = await store.getRecords([...expected.map(({ id }) => id), '0'.repeat(64), withdrawn.id])
  assert.equal(lookup.size, 121)
  assert.deepEqual(fake.reads.slice(-2).map(query => query.limit), [100, 22])
  const withdrawnRow = fake.documents.get(`rank_records/${withdrawn.id}`)
  assert.deepEqual(Object.keys(withdrawnRow ?? {}).sort(), ['_id', 'expiresAtMs', 'ownerId', 'revision', 'state'])
})

test('签收发布和退役使用同一登记版本，轮次登记可与附件事务共用', async () => {
  const empty = selectRankingRelease('precision-speed-empty-v1')
  assert.equal(empty.catalog.getCombination(pair), undefined)
  assert.throws(() => selectRankingRelease(release.revision, [{ ...release, kind: 'fixture' }]), /发布登记/)
  assert.throws(() => selectRankingRelease(release.revision, [release, retiredRelease, release]), /发布登记/)
  const unsigned = {
    ...release,
    transportManifest: {
      ...manifest,
      nodes: [{ ...node, profiles: { ...node.profiles, wifi: { ...node.profiles.wifi, verification: { ios: '', android: 'accepted' } } } }],
    },
  }
  assert.throws(() => selectRankingRelease(release.revision, [unsigned]), /尚未签收/)
  assert.equal(selectRankingRelease(release.revision, [release]).transportManifest, manifest)

  const { assemble, fake, publish, withdraw, setTime, runTransaction } = fixture()
  assert.throws(() => assemble({ RANKING_PUBLICATION_LIMIT: '-1' }), /RANKING_PUBLICATION_LIMIT/)
  assert.throws(() => assemble({ RANKING_PUBLICATION_LIMIT: '1\n' }), /RANKING_PUBLICATION_LIMIT/)
  assert.throws(() => assemble({ CURSOR_SIGNING_KEY: 'a' }), /CURSOR_SIGNING_KEY/)
  assert.throws(() => assemble({ SCORE_CATALOG_REVISION: 'unknown' }), /SCORE_CATALOG_REVISION/)
  const { invoke } = assemble()
  const { invoke: emptyCatalog } = assemble({ SCORE_CATALOG_REVISION: empty.catalog.revision })
  const { invoke: retired } = assemble({ SCORE_CATALOG_REVISION: retiredRelease.revision })
  const scoreReport = score(99)
  assertError(await emptyCatalog(publish(scoreReport, 'before-sign-off')), 'INVALID_SCORE')
  assertError(await emptyCatalog(compare(scoreReport), guest), 'INVALID_SCORE')
  assert.deepEqual(assertData<RankListData>(await emptyCatalog(list())).items, [])
  assert.equal(fake.documents.size, 0)
  const id = scoreKeyFor(scope, scoreReport.roundId)
  const { catalog } = selectRankingRelease(release.revision, [release])
  const validated = validateScoreReport(scoreReport, catalog, startMs)
  assert.ok(validated.ok)
  await runTransaction(async (transaction) => {
    const scoreClaims = cloudbaseScoreClaimTransaction(transaction)
    const prepared = await prepareScoreClaim(scoreClaims, scope, validated.data, 'alice-internal-owner', startMs - 1)
    assert.ok(prepared.ok && prepared.data.newClaim)
    await scoreClaims.insertScoreClaim(prepared.data.newClaim)
  })
  assertError(await retired(publish(scoreReport, 'retired-before-publication')), 'INVALID_SCORE')
  assertError(await invoke(publish(scoreReport, 'another-owner', 0, 'bob'), bob), 'INVALID_SCORE')
  const posting = publish(scoreReport, 'accepted-round')
  assertData(await invoke(posting))
  assert.equal(fake.collectionRows('score_claims')[0].acceptedAtMs, startMs - 1)
  assert.equal(assertData<RankListData>(await retired(list())).items[0].nodeLabel, node.label)
  assertError(await retired(compare(scoreReport), guest), 'INVALID_SCORE')
  assert.equal(assertData<RankStatusData>(await retired(status(scoreReport.roundId))).state, 'published')
  assert.equal(assertData<RankStatusData>(await retired(withdraw(id, 'withdraw-retired'))).state, 'withdrawn')
  assert.equal(assertData<RankStatusData>(await retired(posting)).state, 'withdrawn')
  assertError(await retired(publish(scoreReport, 'republish-retired', 2)), 'INVALID_SCORE')
  setTime(scoreReport.finishedAtMs + rankingWindowMs)
  assert.equal(assertData<RankStatusData>(await retired(status(scoreReport.roundId))).state, 'ended')
})
