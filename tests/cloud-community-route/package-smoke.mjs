import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'

const require = createRequire(process.argv[2]
  ? resolve(process.argv[2], 'index.js')
  : new URL('../../server/adapters/cloudbase/dist/precision_business/index.js', import.meta.url))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
const { EJSON } = require('bson')

const OPENID = 'fixture-trusted-openid'
const APPID = 'wx-fixture-app'
const ENV = 'fixture-community-env'
const rankingRevision = process.env.SCORE_CATALOG_REVISION ?? 'precision-speed-empty-v1'
const identityKey = Buffer.alloc(32, 1).toString('base64url')
const cursorKey = Buffer.alloc(32, 2).toString('base64url')
const now = Date.now()
Object.assign(process.env, {
  PRECISION_WX_APPID: APPID,
  CLOUDBASE_ENV: ENV,
  ALLOW_WX_DEVTOOLS: 'false',
  IDENTITY_HASH_KEY: identityKey,
  CURSOR_SIGNING_KEY: cursorKey,
  WX_APP_SECRET: 'fixture-app-secret',
  WX_CONTEXT_KEYS: 'WX_APPID,WX_OPENID',
  WX_APPID: APPID,
  WX_OPENID: OPENID,
  TCB_ENV: ENV,
  TCB_SOURCE: 'wx_client',
})
Date.now = () => now

const active = new Map()
const actions = []
const queries = []
let documents = new Map()
let transactionId = 0
let conflict = false
let rankQueryError = false

function match(document, query) {
  return Object.entries(query).every(([key, value]) => {
    if (key === '$and') {
      return value.every(filter => match(document, filter))
    }
    if (key === '$or') {
      return value.some(filter => match(document, filter))
    }
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).every(([op, bound]) => {
        if (op === '$lte') {
          return document[key] <= bound
        }
        assert.equal(op, '$lt')
        return document[key] < bound
      })
    }
    return document[key] === value
  })
}

transport.request = async ({ params }) => {
  const { action, transactionId: id, collectionName, data, order, limit, projection, query } = params
  actions.push(action)
  if (action === 'database.startTransaction') {
    const id = String(++transactionId)
    active.set(id, new Map(documents))
    return { transactionId: id }
  }
  if (action === 'database.abortTransaction') {
    assert.ok(active.delete(id))
    return {}
  }
  if (action === 'database.commitTransaction') {
    assert.ok(active.has(id))
    const next = active.get(id)
    if (conflict && [...next.keys()].some(key => key.startsWith('replies/'))) {
      conflict = false
      return { code: 'DATABASE_TRANSACTION_CONFLICT', message: 'fixture conflict' }
    }
    documents = next
    active.delete(id)
    return {}
  }

  const working = id ? active.get(id) : documents
  assert.ok(working)
  const filter = query && EJSON.parse(query)
  if (action === 'database.getDocument') {
    if (filter._id && !order) {
      const document = working.get(`${collectionName}/${filter._id}`)
      return { data: { list: document ? [EJSON.stringify(document)] : [] } }
    }
    assert.equal(id, undefined)
    const sort = EJSON.parse(order)
    if (collectionName === 'rank_records') {
      assert.deepEqual(Object.entries(sort), [['finishedAtMs', -1], ['publishedAtMs', -1], ['_id', -1]])
      assert.deepEqual(EJSON.parse(projection), { _id: 1, revision: 1, finishedAtMs: 1, publishedAtMs: 1 })
      assert.deepEqual(filter, {
        $and: [
          { state: 'published', publishedAtMs: { $lte: now }, finishedAtMs: { $gt: now - 604_800_000 } },
          { finishedAtMs: { $lte: now } },
        ],
      })
      assert.equal(limit, 6)
      if (rankQueryError) {
        return { code: 'DATABASE_PERMISSION_DENIED', message: 'fixture-private-sdk-error' }
      }
      return { data: { list: [] } }
    }
    assert.deepEqual(Object.entries(sort), [['publishedAtMs', -1], ['_id', -1]])
    assert.deepEqual(EJSON.parse(projection), { _id: 1, publishedAtMs: 1 })
    assert.equal(limit, 6)
    queries.push(filter)
    const rows = [...working.entries()]
      .filter(([key, document]) => key.startsWith(`${collectionName}/`) && match(document, filter))
      .map(([, document]) => document)
      .sort((a, b) => b._id.localeCompare(a._id))
      .map(({ _id, publishedAtMs }) => EJSON.stringify({ _id, publishedAtMs }))
    return { data: { list: rows } }
  }
  assert.ok(id)
  if (action === 'database.insertDocument') {
    const [document] = data.map(value => EJSON.parse(value))
    const key = `${collectionName}/${document._id}`
    assert.ok(!working.has(key))
    working.set(key, document)
    return { data: { insertedIds: [document._id] } }
  }
  assert.equal(action, 'database.modifyDocument')
  const key = `${collectionName}/${filter._id}`
  const current = working.get(key)
  assert.ok(current)
  const changes = EJSON.parse(data)
  assert.ok(!Object.hasOwn(changes, '_id'))
  if (params.merge) {
    assert.equal(params.upsert, false)
    const expected = collectionName === 'sessions' ? { revokedAtMs: now } : { toRevision: 2 }
    assert.ok(collectionName === 'sessions' || collectionName === 'rank_intervals')
    assert.deepEqual(changes, { $set: expected })
    working.set(key, { ...current, ...changes.$set })
  }
  else {
    assert.equal(params.merge, false)
    assert.equal(params.upsert, true)
    working.set(key, { ...changes, _id: filter._id })
  }
  return { data: { updated: 1 } }
}

let checks = 0
let fetches = 0
globalThis.fetch = async (target, init) => {
  const url = new URL(String(target))
  assert.equal(url.origin, 'https://api.weixin.qq.com')
  assert.equal(active.size, 0)
  const body = JSON.parse(init.body)
  if (url.pathname === '/cgi-bin/stable_token') {
    fetches++
    assert.equal(body.force_refresh, false)
    return Response.json({ access_token: 'fixture-token', expires_in: 7200 })
  }
  checks++
  assert.equal(url.pathname, '/wxa/msg_sec_check')
  assert.equal(url.searchParams.get('access_token'), 'fixture-token')
  assert.equal(body.openid, OPENID)
  assert.equal(body.version, 2)
  return Response.json({ errcode: 0, result: { suggest: 'pass' } })
}

function loadEntrypoint() {
  const entrypoint = require.resolve('./index.js')
  delete require.cache[entrypoint]
  return require(entrypoint).main
}

let main = loadEntrypoint()

function event(op, input, extras = {}) {
  return { v: 1, op, input, OPENID: 'forged-openid', ...extras }
}

async function call(op, input, extras = {}) {
  const result = await main(event(op, input, extras))
  assert.ok(result.ok, JSON.stringify(result))
  return result.data
}

async function fail(request, error) {
  const result = await main(request)
  assert.match(result.requestId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(result, { ok: false, error, requestId: result.requestId, serverTimeMs: now })
}

async function smokeRanking(sessionToken) {
  const rankingList = event('ranking.list', { limit: 1 })
  const unavailable = { code: 'UNAVAILABLE', retryable: true }
  Object.assign(process.env, {
    RANKING_PUBLICATION_LIMIT: '2',
    RANKING_PUBLICATION_WINDOW_SECONDS: '60',
    RANKING_COMPARISON_LIMIT: '2',
    RANKING_COMPARISON_WINDOW_SECONDS: '60',
    RANKING_MAX_SAMPLES: '500',
  })

  for (const configuration of [
    { SCORE_CATALOG_REVISION: undefined, CURSOR_SIGNING_KEY: cursorKey },
    { SCORE_CATALOG_REVISION: 'fixture-private-revision', CURSOR_SIGNING_KEY: cursorKey },
    { SCORE_CATALOG_REVISION: rankingRevision, CURSOR_SIGNING_KEY: undefined },
  ]) {
    for (const [key, value] of Object.entries(configuration)) {
      if (value === undefined) {
        delete process.env[key]
      }
      else {
        process.env[key] = value
      }
    }
    main = loadEntrypoint()
    const before = actions.length
    await fail(rankingList, unavailable)
    assert.equal(actions.length, before)
    assert.equal((await call('community.list', { limit: 1 })).items.length, 1)
    const session = await call('identity.session', {}, { sessionToken })
    assert.deepEqual(Object.keys(session).sort(), ['canModerate', 'expiresAtMs', 'nickname'])
  }

  process.env.SCORE_CATALOG_REVISION = rankingRevision
  process.env.CURSOR_SIGNING_KEY = cursorKey
  delete process.env.IDENTITY_HASH_KEY
  main = loadEntrypoint()
  await fail(rankingList, unavailable)
  process.env.IDENTITY_HASH_KEY = identityKey
  process.env.TCB_SOURCE = 'wx_devtools'
  const before = actions.length
  await fail({ ...rankingList, SOURCE: 'wx_client', APPID, ENV }, { code: 'FORBIDDEN', retryable: false })
  assert.equal(actions.length, before)
  process.env.TCB_SOURCE = 'wx_client'
  await fail({ ...rankingList, v: 2 }, { code: 'UNSUPPORTED_VERSION', retryable: false, issues: [{ field: 'v', reason: 'unsupported_version' }] })
  assert.equal(actions.length, before)

  assert.deepEqual(await call(rankingList.op, rankingList.input), { items: [], asOfMs: now, nextCursor: null, unavailableRecordIds: [] })
  rankQueryError = true
  await fail(rankingList, unavailable)
  rankQueryError = false

  const roundId = Buffer.alloc(16, 4).toString('base64url')
  const status = { roundId }
  assert.deepEqual(await call('ranking.status', status, { sessionToken }), { state: 'unpublished', revision: 0 })
  const scoreReport = { v: 1, roundId, nodeId: 'test-node', methodId: 'wifi-v1', finishedAtMs: now - 100, downloadBps: 1000, uploadBps: 1000, latencyMs: 12, networkType: 'wifi' }
  const mutation = requestId => ({ sessionToken, mutation: { requestId, startedAtMs: now } })
  const invalidScore = { code: 'INVALID_SCORE', retryable: false, issues: [{ field: 'scoreReport', reason: 'unregistered_combination' }] }
  await fail(event('ranking.compare', { scoreReport }), invalidScore)
  await fail(event('ranking.publish', { scoreReport, expectedRevision: 0 }, mutation('rank-publish')), invalidScore)

  const session = [...documents.values()].find(document => document.appId === APPID)
  assert.ok(session)
  const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  const recordId = hash('precision.score.key.v1', APPID, ENV, roundId)
  const { nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType } = scoreReport
  const clockId = hash('precision.ranking.clock.v1', APPID, ENV, nodeId, methodId)
  const intervalId = hash('precision.ranking.interval.v1', recordId, 1)
  const base = { _id: recordId, ownerId: session.userId, expiresAtMs: now + 60_000 }
  documents.set(`rank_records/${recordId}`, { ...base, state: 'published', revision: 1, publishedAtMs: now, sampleFromRevision: 1, nodeId, methodId, finishedAtMs, downloadBps, uploadBps, latencyMs, networkType })
  documents.set(`rank_clocks/${clockId}`, { _id: clockId, nodeId, methodId, revision: 1 })
  documents.set(`rank_intervals/${intervalId}`, { _id: intervalId, scoreKey: recordId, fromRevision: 1, toRevision: Number.MAX_SAFE_INTEGER })
  assert.deepEqual(await call('ranking.status', status, { sessionToken }), { state: 'published', revision: 1, recordId, expiresAtMs: base.expiresAtMs })

  const withdrawal = { recordId, expectedRevision: 1 }
  const withdrawn = { state: 'withdrawn', revision: 2, recordId, expiresAtMs: base.expiresAtMs }
  assert.deepEqual(await call('ranking.withdraw', withdrawal, mutation('rank-withdraw')), withdrawn)
  assert.deepEqual(await call('ranking.withdraw', withdrawal, mutation('rank-withdraw')), withdrawn)
  assert.deepEqual(await call('ranking.status', status, { sessionToken }), withdrawn)
  assert.deepEqual(documents.get(`rank_records/${recordId}`), { ...base, state: 'withdrawn', revision: 2 })
  assert.equal(documents.get(`rank_clocks/${clockId}`).revision, 2)
  assert.equal(documents.get(`rank_intervals/${intervalId}`).toRevision, 2)
  const receipts = [...documents.values()].filter(document => document.recordId === recordId)
  assert.equal(receipts.length, 1)
  assert.equal(active.size, 0)

  process.env.WX_OPENID = 'fixture-other-account'
  await fail(event('ranking.status', status, { sessionToken, OPENID }), { code: 'AUTH_REQUIRED', retryable: false })
  process.env.WX_OPENID = OPENID
  assert.deepEqual(await call('identity.close', {}, { sessionToken }), { closed: true })
  await fail(event('ranking.status', status, { sessionToken }), { code: 'AUTH_REQUIRED', retryable: false })
}

async function smoke() {
  const { sessionToken } = await call('identity.open', {})
  const mutation = requestId => ({ sessionToken, mutation: { requestId, startedAtMs: now } })
  const draft = { category: 'networkExperience', title: '网络体验', body: '文字正文', imageIds: [], topics: [] }
  const first = await call('community.submitPost', { ...draft, draftId: 'one' }, mutation('submit-one'))
  const second = await call('community.submitPost', { ...draft, draftId: 'two' }, mutation('submit-two'))
  const expected = [first.postId, second.postId].sort().reverse()
  const page = await call('community.list', { limit: 1, category: draft.category })
  assert.equal(page.items[0].postId, expected[0])
  assert.ok(page.nextCursor)
  const nextPage = await call('community.list', { limit: 1, category: draft.category, cursor: page.nextCursor })
  assert.equal(nextPage.items[0].postId, expected[1])
  assert.equal(nextPage.nextCursor, null)
  assert.deepEqual(queries, [
    { category: draft.category, state: 'published', publishedAtMs: { $lte: now } },
    {
      $and: [
        { category: draft.category, state: 'published', publishedAtMs: { $lte: now } },
        { $or: [{ publishedAtMs: { $lt: now } }, { publishedAtMs: now, _id: { $lt: expected[0] } }] },
      ],
    },
  ])
  conflict = true
  const replyInput = { postId: first.postId, body: '回复正文' }
  const reply = await call('community.createReply', replyInput, mutation('reply'))
  assert.equal(reply.replyCount, 1)
  assert.deepEqual(await call('community.createReply', replyInput, mutation('reply')), reply)
  assert.equal(actions.filter(action => action === 'database.abortTransaction').length, 1)
  assert.equal((await call('community.post', { postId: first.postId })).replyCount, 1)
  assert.equal(fetches, 1)
  assert.equal(checks, 5)
  assert.equal(active.size, 0)
  await smokeRanking(sessionToken)
  assert.ok(!JSON.stringify([...documents]).includes(OPENID))
  process.stdout.write('precision_business package smoke passed\n')
}

void smoke().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exitCode = 1
})
