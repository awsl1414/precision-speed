import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { isDeepStrictEqual } from 'node:util'
import { storageKey } from '../../server/adapters/cloudbase/business/media-records.ts'
import { moderationCaseId } from '../../server/modules/moderation/cases.ts'
import { smokeRichCommunity } from './rich-sdk-smoke.mjs'
import { smokeWechatEnvelope } from './wechat-envelope-smoke.mjs'

assert.equal(process.version, 'v24.11.1')
assert.ok([2, 3, 6].includes(process.argv.length), 'Usage: package-smoke.mjs [candidate-directory [deployed-directory old-client-js new-client-js]]')
const require = createRequire(process.argv[2]
  ? resolve(process.argv[2], 'index.js')
  : new URL('../../server/adapters/cloudbase/dist/precision_business/index.js', import.meta.url))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
const { EJSON } = require('bson')
assert.equal(require('cos-nodejs-sdk-v5/package.json').version, '3.0.0')

const OPENID = 'fixture-trusted-openid'
const APPID = 'wx-fixture-app'
const ENV = 'fixture-community-env'
const rankingRevision = process.env.SCORE_CATALOG_REVISION ?? 'precision-speed-empty-v1'
const identityKey = Buffer.alloc(32, 1).toString('base64url')
const cursorKey = Buffer.alloc(32, 2).toString('base64url')
let now = Math.floor(Date.now() / 60_000) * 60_000 + 10_000
const cosBucket = 'fixture-1250000000'
const cosRegion = 'ap-shanghai'
const uploadHost = `${cosBucket}.cos.${cosRegion}.myqcloud.com`
const mediaOrigin = 'https://media.example.test'
const role = {
  TENCENTCLOUD_SECRETID: 'fixture-role-id',
  TENCENTCLOUD_SECRETKEY: 'fixture-private-role-key',
  TENCENTCLOUD_SESSIONTOKEN: 'fixture-role-token',
}
delete process.env.COS_BUCKET
delete process.env.COS_REGION
delete process.env.MEDIA_ORIGIN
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
const documents = new Map()
let transactionId = 0
let conflict = false
let rankQueryError = false
let rejectReceipt = false
let loseCommitResponse = false
let unknownCommitId
let rejectText
let unavailableText
let loseAcceptedText
let richSmoke = false

function compare(a, b) {
  return typeof a === 'string' ? Buffer.compare(Buffer.from(a), Buffer.from(b)) : a - b
}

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
        if (op === '$lt') {
          return compare(document[key], bound) < 0
        }
        assert.equal(op, '$gt')
        return compare(document[key], bound) > 0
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
    active.set(id, { snapshot: new Map(documents), writes: new Map() })
    return { transactionId: id }
  }
  if (action === 'database.abortTransaction') {
    if (id === unknownCommitId) {
      unknownCommitId = undefined
      return { code: 'DATABASE_TRANSACTION_NOT_FOUND', message: 'fixture transaction already committed' }
    }
    assert.ok(active.delete(id))
    return {}
  }
  if (action === 'database.commitTransaction') {
    assert.ok(active.has(id))
    const { snapshot, writes } = active.get(id)
    if (conflict && [...writes.keys()].some(key => key.startsWith('replies/'))) {
      conflict = false
      return { code: 'DATABASE_TRANSACTION_CONFLICT', message: 'fixture conflict' }
    }
    if ([...writes.keys()].some(key => !isDeepStrictEqual(snapshot.get(key), documents.get(key)))) {
      return { code: 'DATABASE_TRANSACTION_CONFLICT', message: 'fixture concurrent write' }
    }
    for (const [key, row] of writes) {
      if (row === null) {
        documents.delete(key)
      }
      else {
        documents.set(key, row)
      }
    }
    active.delete(id)
    if (loseCommitResponse) {
      loseCommitResponse = false
      unknownCommitId = id
      return { code: 'FIXTURE_COMMIT_RESPONSE_LOST', message: 'fixture commit response lost' }
    }
    return {}
  }

  const working = id ? active.get(id)?.snapshot : documents
  const writes = id ? active.get(id)?.writes : documents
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
    const fields = EJSON.parse(projection)
    if (collectionName === 'topics') {
      assert.deepEqual(Object.entries(sort), [['normalizedName', 1], ['_id', 1]])
      assert.deepEqual(fields, { _id: 1, normalizedName: 1, discoverable: 1 })
    }
    else if (collectionName === 'topic_links') {
      const recent = Object.hasOwn(sort, 'topicId')
      assert.deepEqual(Object.entries(sort), recent
        ? [['publishedAtMs', -1], ['topicId', 1], ['postId', 1]]
        : [['publishedAtMs', -1], ['postId', -1]])
      assert.deepEqual(fields, { _id: 1, topicId: 1, postId: 1, publishedAtMs: 1 })
    }
    else {
      assert.ok(collectionName === 'posts' || collectionName === 'reports')
      const timeField = collectionName === 'reports' ? 'reportedAtMs' : Object.hasOwn(sort, 'submittedAtMs') ? 'submittedAtMs' : 'publishedAtMs'
      assert.deepEqual(Object.entries(sort), [[timeField, -1], ['_id', -1]])
      assert.deepEqual(fields, { _id: 1, [timeField]: 1 })
      if (timeField !== 'submittedAtMs') {
        assert.equal(limit, 6)
        queries.push(filter)
      }
    }
    assert.ok(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100)
    const rows = [...working.entries()]
      .filter(([key, document]) => key.startsWith(`${collectionName}/`) && match(document, filter))
      .map(([, document]) => document)
      .sort((a, b) => {
        for (const [field, direction] of Object.entries(sort)) {
          const difference = direction * compare(a[field], b[field])
          if (difference !== 0) {
            return difference
          }
        }
        return 0
      })
      .slice(0, limit)
      .map(document => EJSON.stringify(Object.fromEntries(Object.keys(fields).map(field => [field, document[field]]))))
    return { data: { list: rows } }
  }
  assert.ok(id)
  if (action === 'database.insertDocument') {
    if (collectionName === 'mutation_receipts' && rejectReceipt) {
      return { code: 'DATABASE_PERMISSION_DENIED', message: 'fixture receipt write denied' }
    }
    const [document] = data.map(value => EJSON.parse(value))
    const key = `${collectionName}/${document._id}`
    if (working.has(key) || writes.has(key)) {
      return { code: 'DATABASE_DUPLICATE_WRITE', message: 'fixture duplicate' }
    }
    writes.set(key, document)
    return { data: { insertedIds: [document._id] } }
  }
  if (action === 'database.removeDocument') {
    assert.ok(collectionName === 'topic_links' || collectionName === 'media_uploads')
    assert.equal(params.multi, false)
    const key = `${collectionName}/${filter._id}`
    const deleted = writes.has(key) ? writes.get(key) !== null : working.has(key)
    writes.set(key, null)
    return { data: { deleted: Number(deleted) } }
  }
  assert.equal(action, 'database.modifyDocument')
  const key = `${collectionName}/${filter._id}`
  const current = writes.has(key) ? writes.get(key) : working.get(key)
  assert.ok(current)
  const changes = EJSON.parse(data)
  assert.ok(!Object.hasOwn(changes, '_id'))
  if (params.merge) {
    assert.equal(params.upsert, false)
    let expected
    if (collectionName === 'topics') {
      expected = {
        normalizedName: current.normalizedName,
        name: current.name,
        publicPostCount: changes.$set.publicPostCount,
        discoverable: changes.$set.publicPostCount > 0,
      }
      assert.equal(Math.abs(expected.publicPostCount - current.publicPostCount), 1)
    }
    else if (collectionName === 'moderation_inbox') {
      expected = { state: changes.$set.state, nextRunAtMs: changes.$set.nextRunAtMs }
    }
    else {
      assert.ok(collectionName === 'sessions' || collectionName === 'rank_intervals')
      expected = collectionName === 'sessions' ? { revokedAtMs: now } : { toRevision: 2 }
    }
    assert.deepEqual(changes, { $set: expected })
    writes.set(key, { ...current, ...changes.$set })
  }
  else {
    assert.equal(params.merge, false)
    assert.equal(params.upsert, true)
    writes.set(key, { ...changes, _id: filter._id })
  }
  return { data: { updated: 1 } }
}

let checks = 0
let fetches = 0
const cosObjects = new Map()
let failCosCopy = false
globalThis.fetch = async (target, init) => {
  const url = new URL(String(target))
  if (!richSmoke) {
    assert.equal(active.size, 0)
  }
  if (url.origin === `https://${uploadHost}`) {
    assert.equal(url.search, '')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers['x-cos-security-token'], role.TENCENTCLOUD_SESSIONTOKEN)
    assert.match(init.headers.authorization, /q-ak=fixture-role-id&/)
    if (init.method === 'HEAD') {
      const size = cosObjects.get(url.pathname)
      return size === undefined
        ? new Response(null, { status: 404 })
        : new Response(null, { headers: { 'content-length': String(size), 'etag': '"fixture-etag"' } })
    }
    assert.equal(init.method, 'PUT')
    assert.match(url.pathname, /^\/community-media\/sealed\/[\w-]+$/)
    assert.equal(init.headers['x-cos-copy-source-if-match'], '"fixture-etag"')
    assert.equal(init.headers['x-cos-forbid-overwrite'], 'true')
    if (failCosCopy) {
      return new Response('<Error><Code>AccessDenied</Code><Message>fixture-private-cos-error</Message></Error>', { status: 403 })
    }
    const size = cosObjects.get(init.headers['x-cos-copy-source'].slice(uploadHost.length))
    assert.ok(size)
    cosObjects.set(url.pathname, size)
    return new Response('<CopyObjectResult><ETag>"fixture-etag"</ETag></CopyObjectResult>')
  }
  assert.equal(url.origin, 'https://api.weixin.qq.com')
  const body = JSON.parse(init.body)
  if (url.pathname === '/cgi-bin/stable_token') {
    fetches++
    assert.equal(body.force_refresh, false)
    return Response.json({ access_token: 'fixture-token', expires_in: 7200 })
  }
  checks++
  assert.equal(url.pathname, '/wxa/msg_sec_check')
  assert.equal(url.searchParams.get('access_token'), 'fixture-token')
  if (richSmoke) {
    assert.ok(body.openid === OPENID || body.openid === 'fixture-rich-other-user')
  }
  else {
    assert.equal(body.openid, process.env.WX_OPENID)
  }
  assert.equal(body.version, 2)
  if (body.content === loseAcceptedText) {
    loseCommitResponse = true
    loseAcceptedText = undefined
  }
  return body.content === unavailableText
    ? Response.json({ errcode: 45009 })
    : Response.json({ errcode: 0, result: { suggest: body.content === rejectText ? 'risky' : 'pass' } })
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

async function call(op, input, extras = {}, context) {
  const result = await main(event(op, input, extras), context)
  assert.ok(result.ok, JSON.stringify(result))
  assert.match(result.requestId, /^[a-f0-9-]{36}$/)
  assert.equal(result.serverTimeMs, now)
  return result.data
}

async function fail(request, error, context) {
  const result = await main(request, context)
  assert.match(result.requestId, /^[a-f0-9-]{36}$/)
  assert.deepEqual(result, { ok: false, error, requestId: result.requestId, serverTimeMs: now })
}

async function smokeAuthorReads(draft, first, second, sessionToken) {
  const auth = { sessionToken }
  const mutation = requestId => ({ ...auth, mutation: { requestId, startedAtMs: now } })
  const required = { code: 'AUTH_REQUIRED', retryable: false }
  const missing = { code: 'NOT_FOUND', retryable: false }
  const invalidCursor = { code: 'CURSOR_INVALID', retryable: false }
  const firstStatus = { draftId: 'one' }
  assert.deepEqual(await call('community.draftStatus', firstStatus, auth), { post: first })
  const detail = await call('community.myPost', { postId: first.postId }, auth)
  assert.deepEqual(detail, { ...first, category: draft.category, title: draft.title, body: draft.body, imageCount: 0, imageIds: [], topics: [] })

  const expected = [first.postId, second.postId].sort().reverse()
  const page = await call('community.mine', { limit: 1 }, auth)
  assert.equal(page.items[0].postId, expected[0])
  assert.ok(page.nextCursor)
  const continuation = { limit: 1, cursor: page.nextCursor }
  const next = await call('community.mine', continuation, auth)
  assert.equal(next.items[0].postId, expected[1])
  assert.equal(next.asOfMs, page.asOfMs)
  assert.equal(next.nextCursor, null)

  process.env.WX_OPENID = 'fixture-other-account'
  const other = { sessionToken: (await call('identity.open', {})).sessionToken }
  for (const [op, input] of [
    ['community.mine', {}],
    ['community.myPost', { postId: first.postId }],
    ['community.draftStatus', firstStatus],
  ]) {
    await fail(event(op, input, { ...auth, OPENID }), required)
    await fail(event(op, input), required)
  }
  await fail(event('community.mine', continuation, other), invalidCursor)
  await fail(event('community.myPost', { postId: first.postId }, other), missing)
  assert.deepEqual(await call('community.draftStatus', firstStatus, other), { post: null })
  assert.deepEqual(await call('community.mine', {}, other), { items: [], asOfMs: now, nextCursor: null })
  process.env.WX_OPENID = OPENID

  const original = { ...draft, draftId: 'revised', title: '待修改标题' }
  const draftKey = { draftId: original.draftId }
  assert.deepEqual(await call('community.draftStatus', draftKey, auth), { post: null })
  rejectText = original.title
  await fail(event('community.submitPost', original, mutation('rejected')), {
    code: 'CONTENT_REJECTED',
    retryable: false,
    issues: [{ field: 'title', reason: 'rejected' }],
  })
  rejectText = undefined
  const { post: rejected } = await call('community.draftStatus', draftKey, auth)
  assert.deepEqual(rejected, { postId: rejected.postId, revision: 1, state: 'rejected', submittedAtMs: now })
  assert.deepEqual((await call('community.myPost', { postId: rejected.postId }, auth)).issues, [{ field: 'title', reason: 'rejected' }])

  const revision = { ...original, title: '修改后标题', postId: rejected.postId, expectedRevision: rejected.revision }
  const retry = mutation('revised')
  loseAcceptedText = revision.title
  await fail(event('community.submitPost', revision, retry), { code: 'UNAVAILABLE', retryable: true })
  main = loadEntrypoint()
  const { post: revised } = await call('community.draftStatus', draftKey, auth)
  assert.deepEqual(revised, { postId: rejected.postId, revision: 2, state: 'published', submittedAtMs: now, publishedAtMs: now })
  const previousChecks = checks
  assert.deepEqual(await call('community.submitPost', revision, retry), revised)
  assert.equal(checks, previousChecks)
  await fail(event('community.submitPost', revision, mutation('stale-revision')), { code: 'CONFLICT', retryable: false })
  assert.deepEqual(await call('community.deletePost', { postId: revised.postId, expectedRevision: revised.revision }, mutation('delete-revised')), { removed: true })
  await fail(event('community.myPost', { postId: revised.postId }, auth), missing)
  assert.deepEqual(await call('community.draftStatus', draftKey, auth), { post: null })
  assert.deepEqual((await call('community.mine', {}, auth)).items.map(({ postId }) => postId), expected)
  assert.equal(active.size, 0)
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

async function smokeModeration(first, second, replyId) {
  delete process.env.SCORE_CATALOG_REVISION
  main = loadEntrypoint()
  const author = await call('identity.open', {})
  const maintainerOpenId = 'fixture-maintainer-openid'
  process.env.WX_OPENID = maintainerOpenId
  const { sessionToken } = await call('identity.open', {})
  const sessionHash = createHash('sha256').update('precision.identity.session.v1\0').update(sessionToken).digest('hex')
  const { userId } = documents.get(`sessions/${sessionHash}`)
  const roleKey = `maintainers/${userId}`
  const setRole = enabled => documents.set(roleKey, { _id: userId, enabled })
  const auth = { sessionToken }
  const mutation = (requestId, token = sessionToken) => ({ sessionToken: token, mutation: { requestId, startedAtMs: now } })
  const forbidden = { code: 'FORBIDDEN', retryable: false }
  const unavailable = { code: 'UNAVAILABLE', retryable: true }
  const notFound = { code: 'NOT_FOUND', retryable: false }

  const reportInput = { targetType: 'post', targetId: second.postId, reason: 'spam' }
  await fail(event('community.report', reportInput, auth), { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'mutation', reason: 'required' }] })
  await fail(event('community.report', { ...reportInput, targetId: 2 }, mutation('malformed')), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'targetId', reason: 'invalid' }],
  })
  const report = await call('community.report', reportInput, mutation('report-post'))
  assert.equal(report.result, 'submitted')
  assert.deepEqual(await call('community.report', reportInput, mutation('report-post')), report)
  assert.deepEqual(await call('community.report', reportInput, mutation('report-post-again')), { ...report, result: 'duplicate' })
  const authorPost = await call('community.report', { ...reportInput, targetId: first.postId }, mutation('report-author-post'))
  const authorReply = await call('community.report', { targetType: 'reply', targetId: replyId, reason: 'other' }, mutation('report-author-reply'))

  const listInput = { state: 'pending', limit: 1 }
  const detail = { reportId: report.reportId }
  const takeDown = { ...detail, expectedTargetRevision: second.revision }
  await fail(event('moderation.reports', listInput, auth), forbidden)
  setRole(true)
  const page = await call('moderation.reports', listInput, auth)
  const expectedIds = [report, authorPost, authorReply].map(({ reportId }) => reportId).sort().reverse()
  assert.equal(page.items[0].reportId, expectedIds[0])
  assert.ok(page.nextCursor)
  assert.equal((await call('moderation.reports', { ...listInput, cursor: page.nextCursor }, auth)).items[0].reportId, expectedIds[1])
  process.env.WX_OPENID = OPENID
  await fail(event('moderation.report', detail, { ...auth, OPENID: maintainerOpenId, userInfo: { openId: maintainerOpenId } }), { code: 'AUTH_REQUIRED', retryable: false })
  process.env.WX_OPENID = maintainerOpenId
  assert.deepEqual(await call('moderation.report', detail, auth), {
    ...detail,
    reason: 'spam',
    targetType: 'post',
    preview: '网络体验',
    reportedAtMs: now,
    state: 'pending',
    postId: second.postId,
    category: 'networkExperience',
    title: '网络体验',
    body: '文字正文',
    targetRevision: second.revision,
    imageIds: [],
  })
  setRole(false)
  await fail(event('moderation.report', detail, auth), forbidden)
  await fail(event('moderation.takeDown', takeDown, mutation('take-down')), forbidden)
  setRole(true)

  const beforeTakeDown = [...documents]
  rejectReceipt = true
  await fail(event('moderation.takeDown', takeDown, mutation('take-down')), unavailable)
  rejectReceipt = false
  assert.deepEqual([...documents], beforeTakeDown)
  assert.equal(active.size, 0)

  loseCommitResponse = true
  const start = actions.length
  await fail(event('moderation.takeDown', takeDown, mutation('take-down')), unavailable)
  assert.equal(actions.slice(start).filter(action => action === 'database.commitTransaction').length, 1)
  assert.equal(unknownCommitId, undefined)
  const processed = { ...detail, state: 'processed', outcome: 'takenDown', processedAtMs: now }
  assert.deepEqual(await call('moderation.takeDown', takeDown, mutation('take-down')), processed)
  assert.equal((await call('moderation.report', detail, auth)).outcome, 'takenDown')
  await fail(event('community.post', { postId: second.postId }), notFound)
  assert.deepEqual((await call('community.list', { limit: 1 })).items.map(({ postId }) => postId), [first.postId])
  for (const [collection, fields] of [
    ['moderation_actions', { actorId: userId, requestId: 'take-down' }],
    ['work_items', { kind: 'moderation.cleanup', nextRunAtMs: now + 86_400_000 }],
  ]) {
    const rows = [...documents].filter(([key]) => key.startsWith(`${collection}/`))
    assert.equal(rows.length, 1)
    assert.equal(rows[0][1].targetId, second.postId)
    for (const [key, expected] of Object.entries(fields)) {
      assert.equal(rows[0][1][key], expected)
    }
  }

  process.env.WX_OPENID = OPENID
  const deleteReply = mutation('delete-author-reply', author.sessionToken)
  const beforeDelete = [...documents]
  rejectReceipt = true
  await fail(event('community.deleteReply', { replyId }, deleteReply), unavailable)
  rejectReceipt = false
  assert.deepEqual([...documents], beforeDelete)
  assert.deepEqual(await call('community.deleteReply', { replyId }, deleteReply), { removed: true })
  assert.deepEqual(await call('community.deleteReply', { replyId }, deleteReply), { removed: true })
  assert.equal((await call('community.post', { postId: first.postId })).replyCount, 0)
  assert.deepEqual(await call('community.deletePost', { postId: first.postId, expectedRevision: first.revision }, mutation('delete-author-post', author.sessionToken)), { removed: true })
  await fail(event('community.replies', { postId: first.postId }), notFound)
  const authorAuth = { sessionToken: author.sessionToken }
  const takenDown = { postId: second.postId, title: '网络体验', submittedAtMs: second.submittedAtMs, revision: second.revision + 1, state: 'takenDown' }
  assert.deepEqual(await call('community.myPost', { postId: second.postId }, authorAuth), takenDown)
  assert.deepEqual(await call('community.draftStatus', { draftId: 'two' }, authorAuth), {
    post: { postId: second.postId, submittedAtMs: second.submittedAtMs, revision: takenDown.revision, state: 'takenDown' },
  })
  assert.deepEqual((await call('community.mine', {}, authorAuth)).items, [takenDown])
  process.env.WX_OPENID = maintainerOpenId
  for (const { reportId } of [authorPost, authorReply]) {
    const removed = await call('moderation.report', { reportId }, auth)
    assert.equal(removed.outcome, 'targetRemoved')
    assert.equal(removed.targetRevision, 1)
  }
  assert.equal(active.size, 0)
  process.env.WX_OPENID = OPENID
}

async function smokeTopicReads() {
  const { sessionToken, nickname } = await call('identity.open', {})
  const auth = { sessionToken }
  const sessionHash = createHash('sha256').update('precision.identity.session.v1\0').update(sessionToken).digest('hex')
  const { userId } = documents.get(`sessions/${sessionHash}`)
  const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  function seedTopic(name, publicPostCount) {
    const topicId = hash('community.topic', name)
    documents.set(`topics/${topicId}`, { _id: topicId, normalizedName: name, name, publicPostCount, discoverable: publicPostCount > 0 })
    return { topicId, name, publicPostCount }
  }
  const exact = seedTopic('甲网', 2)
  const prefix = seedTopic('甲网方案', 1)
  const contains = seedTopic('校园甲网', 1)
  const zero = seedTopic('甲网旧帖', 0)
  const { topicId } = exact
  const refs = [exact, prefix, contains].map(({ topicId, name }) => ({ topicId, name }))
  const privateKey = 'private-original/fixture-object.jpg'
  function seedLink(postId, state, { publishedAtMs = now, linkTime = publishedAtMs, topics = refs, category = 'networkExperience' } = {}) {
    documents.set(`posts/${postId}`, {
      _id: postId,
      ownerId: userId,
      nickname,
      category,
      title: '网络体验',
      body: '文字正文',
      submittedAtMs: publishedAtMs,
      state,
      revision: 2,
      replyCount: 0,
      publishedAtMs,
      topics,
      imageIds: [privateKey, 'unverified-asset'],
      attachment: { source: 'userShared', nodeLabel: '分享节点', downloadBps: 1_000, uploadBps: 500, latencyMs: 10, networkType: 'wifi', rawKey: privateKey },
    })
    const id = hash('community.topicLink', topicId, postId)
    documents.set(`topic_links/${id}`, { _id: id, topicId, postId, publishedAtMs: linkTime })
  }
  seedLink('topic-z', 'published')
  seedLink('topic-a', 'published', { category: 'broadbandPlan' })
  seedLink('topic-stale-state', 'takenDown')
  seedLink('topic-stale-time', 'published', { publishedAtMs: now - 10, linkTime: now })
  seedLink('topic-stale-ref', 'published', { topics: refs.slice(1) })
  seedLink('topic-0-stale', 'pending')
  seedLink('topic-future', 'published', { publishedAtMs: now + 1 })

  assert.deepEqual(await call('community.topicSearch', { query: '#甲网' }), { items: [exact, prefix, contains], exactTopicId: topicId })
  assert.deepEqual(await call('community.topicSearch', { query: zero.name }), { items: [] })
  assert.deepEqual(await call('community.topicSearch', {}), { items: [exact] })
  assert.deepEqual(await call('community.topicPosts', { topicId: zero.topicId }), { topic: zero, items: [], asOfMs: now, nextCursor: null })
  await fail(event('community.topicPosts', { topicId, category: 'networkExperience' }), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'input', reason: 'unknown_field' }],
  })

  const input = { topicId, limit: 1 }
  const guest = await call('community.topicPosts', input)
  assert.deepEqual(guest.items, [{
    postId: 'topic-z',
    category: 'networkExperience',
    title: '网络体验',
    excerpt: '文字正文',
    nickname,
    publishedAtMs: now,
    replyCount: 0,
    topics: refs.slice(0, 2),
    moreTopics: 1,
    imageCount: 0,
  }])
  assert.ok(guest.nextCursor)
  const owner = await call('community.topicPosts', input, auth)
  assert.deepEqual(owner.items, [{ ...guest.items[0], mine: true }])
  const ownerDetail = await call('community.myPost', { postId: 'topic-z' }, auth)
  assert.deepEqual(ownerDetail, {
    postId: 'topic-z',
    title: '网络体验',
    revision: 2,
    submittedAtMs: now,
    state: 'published',
    publishedAtMs: now,
    category: 'networkExperience',
    body: '文字正文',
    imageCount: 0,
    imageIds: [],
    topics: [refs[0]],
  })

  const invalidCursor = { code: 'CURSOR_INVALID', retryable: false }
  const next = { ...input, cursor: guest.nextCursor }
  await fail(event('community.topicPosts', next, auth), invalidCursor)
  await fail(event('community.topicPosts', { ...next, topicId: prefix.topicId }), invalidCursor)
  await fail(event('community.topicPosts', { ...next, cursor: `${next.cursor}A` }), invalidCursor)
  process.env.CLOUDBASE_ENV = process.env.TCB_ENV = 'fixture-other-environment'
  main = loadEntrypoint()
  await fail(event('community.topicPosts', next), invalidCursor)
  process.env.CLOUDBASE_ENV = process.env.TCB_ENV = ENV
  main = loadEntrypoint()
  const page = await call('community.topicPosts', next)
  assert.deepEqual(page.items.map(({ postId, category }) => [postId, category]), [['topic-a', 'broadbandPlan']])
  assert.equal(page.asOfMs, guest.asOfMs)
  assert.ok(page.nextCursor)
  const end = await call('community.topicPosts', { ...next, cursor: page.nextCursor })
  assert.deepEqual(end.items, [])
  assert.equal(end.nextCursor, null)
}

async function smokeTopicWrites(draft) {
  const { sessionToken } = await call('identity.open', {})
  const mutation = requestId => ({ sessionToken, mutation: { requestId, startedAtMs: now } })
  const input = { ...draft, draftId: 'topic-write', topics: [{ name: '#Cafe\u0301   网' }, { name: '接口排查' }, { name: '宽带速率' }] }
  const bad = { ...input, topics: [{ name: '拒绝词汇' }] }
  rejectText = bad.topics[0].name
  await fail(event('community.submitPost', bad, mutation('reject-topic')), {
    code: 'CONTENT_REJECTED',
    retryable: false,
    issues: [{ field: 'topics', index: 0, reason: 'rejected' }],
  })
  rejectText = undefined
  const { post } = await call('community.draftStatus', { draftId: input.draftId }, { sessionToken })
  assert.equal(post.state, 'rejected')
  const retry = { ...input, postId: post.postId, expectedRevision: post.revision }
  const before = [...documents]
  rejectReceipt = true
  const unavailable = { code: 'UNAVAILABLE', retryable: true }
  await fail(event('community.submitPost', retry, mutation('topic-write')), unavailable)
  rejectReceipt = false
  assert.deepEqual([...documents], before)
  loseAcceptedText = 'Café 网'
  await fail(event('community.submitPost', retry, mutation('topic-write')), unavailable)
  const checkCount = checks
  const first = await call('community.submitPost', retry, mutation('topic-write'))
  assert.equal(checks, checkCount)
  assert.equal(first.revision, 2)
  const found = await call('community.topicSearch', { query: 'CAFÉ 网', limit: 1 })
  const { topicId, ...topic } = found.items[0]
  assert.deepEqual(topic, { name: 'Café 网', publicPostCount: 1 })
  assert.equal(found.exactTopicId, topicId)
  const second = await call('community.submitPost', {
    ...draft,
    category: 'broadbandPlan',
    draftId: 'topic-write-reference',
    topics: [{ topicId }],
  }, mutation('topic-reference'))
  assert.equal(checks, checkCount + 2)
  const { items } = await call('community.topicPosts', { topicId })
  assert.equal(items.length, 2)
  assert.deepEqual(items.find(({ postId }) => postId === first.postId).topics.map(({ name }) => name), ['Café 网', '接口排查'])
  assert.equal(items.find(({ postId }) => postId === first.postId).moreTopics, 1)
  assert.deepEqual((await call('community.post', { postId: first.postId })).topics.map(({ name }) => name), ['Café 网', '接口排查', '宽带速率'])

  process.env.WX_OPENID = 'fixture-topic-maintainer'
  const maintainer = await call('identity.open', {})
  const sessionHash = createHash('sha256').update('precision.identity.session.v1\0').update(maintainer.sessionToken).digest('hex')
  const { userId } = documents.get(`sessions/${sessionHash}`)
  documents.set(`maintainers/${userId}`, { _id: userId, enabled: true })
  const action = requestId => ({ sessionToken: maintainer.sessionToken, mutation: { requestId, startedAtMs: now } })
  const { reportId } = await call('community.report', { targetType: 'post', targetId: first.postId, reason: 'spam' }, action('topic-report'))
  await fail(event('moderation.takeDown', { reportId, expectedTargetRevision: 1 }, action('stale-topic-remove')), { code: 'CONFLICT', retryable: false })
  const takeDown = { reportId, expectedTargetRevision: first.revision }
  await call('moderation.takeDown', takeDown, action('topic-remove'))
  await call('moderation.takeDown', takeDown, action('topic-remove'))
  process.env.WX_OPENID = OPENID
  assert.equal((await call('community.topicPosts', { topicId })).topic.publicPostCount, 1)
  const deletion = { postId: second.postId, expectedRevision: second.revision }
  await call('community.deletePost', deletion, mutation('delete-topic'))
  await call('community.deletePost', deletion, mutation('delete-topic'))
  const zero = await call('community.topicPosts', { topicId })
  assert.deepEqual(zero.topic, { topicId, name: 'Café 网', publicPostCount: 0 })
  assert.deepEqual(zero.items, [])
  assert.equal(active.size, 0)
}

async function smokeMedia(draft) {
  const { sessionToken } = await call('identity.open', {})
  const mutation = requestId => ({ sessionToken, mutation: { requestId, startedAtMs: now } })
  const reserve = 'community.reserveImages'
  const complete = 'community.completeImage'
  const cancel = 'community.cancelImages'
  const grant = 'community.imageGrant'
  const input = { draftId: 'media-draft', images: [{ localImageId: 'one', sizeBytes: 256, mime: 'image/png' }] }
  const unavailable = { code: 'UNAVAILABLE', retryable: true }
  const required = { code: 'AUTH_REQUIRED', retryable: false }
  const missing = { code: 'NOT_FOUND', retryable: false }
  const forbidden = { code: 'FORBIDDEN', retryable: false }
  const reserveEvent = event(reserve, input, mutation('reserve'))
  await fail(reserveEvent, unavailable)
  await fail(event('community.submitPost', { ...draft, draftId: input.draftId, imageIds: ['not-configured'] }, mutation('unconfigured-submit')), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'imageIds', reason: 'unsupported' }],
  })
  Object.assign(process.env, { COS_BUCKET: cosBucket, MEDIA_ORIGIN: mediaOrigin })
  main = loadEntrypoint()
  await fail(reserveEvent, unavailable)
  assert.ok((await call('identity.session', {}, { sessionToken })).nickname)
  Object.assign(process.env, { COS_REGION: cosRegion, MEDIA_ORIGIN: `${mediaOrigin}/unexpected` })
  main = loadEntrypoint()
  await fail(reserveEvent, unavailable)
  Object.assign(process.env, {
    MEDIA_ORIGIN: mediaOrigin,
    TENCENTCLOUD_SECRETID: 'old-role-id',
    TENCENTCLOUD_SECRETKEY: 'old-private-role-key',
    TENCENTCLOUD_SESSIONTOKEN: 'old-role-token',
  })
  main = loadEntrypoint()

  process.env.TCB_SOURCE = 'wx_http'
  await fail({ ...reserveEvent, SOURCE: 'wx_client' }, forbidden, role)
  process.env.TCB_SOURCE = 'wx_client'
  await fail(event(reserve, input, { sessionToken }), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'mutation', reason: 'required' }],
  })
  const expired = { ...reserveEvent, mutation: { ...reserveEvent.mutation, startedAtMs: now - 7 * 86_400_000 } }
  await fail(expired, { code: 'REQUEST_EXPIRED', retryable: false })
  await fail(event(reserve, { ...input, images: [{ ...input.images[0], key: 'forged-key' }] }, mutation('private-key')), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'images', reason: 'unknown-field', index: 0 }],
  })
  await fail(event(reserve, { ...input, images: [{ ...input.images[0], sizeBytes: 20_000_001 }] }, mutation('oversize')), {
    code: 'MEDIA_INVALID',
    retryable: false,
    issues: [{ field: 'images', reason: 'invalid-size', index: 0 }],
  })
  process.env.WX_OPENID = 'fixture-other-media-user'
  await fail({ ...reserveEvent, OPENID }, required, role)
  const other = await call('identity.open', {})
  process.env.WX_OPENID = OPENID
  await fail(reserveEvent, unavailable, { TENCENTCLOUD_SECRETID: role.TENCENTCLOUD_SECRETID })
  const { slots: [slot] } = await call(reserve, input, mutation('reserve'), role)
  assert.equal(slot.uploaded, false)
  assert.equal(slot.localImageId, 'one')
  assert.equal(slot.expiresAtMs, now + 300_000)
  assert.equal(slot.uploadUrl, `https://${uploadHost}/`)
  const fields = slot.formFields
  assert.deepEqual(Object.keys(fields).sort(), [
    'Content-Type',
    'acl',
    'key',
    'policy',
    'q-ak',
    'q-key-time',
    'q-sign-algorithm',
    'q-signature',
    'success_action_status',
    'x-cos-security-token',
  ])
  assert.match(fields.key, /^community-media\/staging\/[\w-]+$/)
  assert.equal(fields['q-ak'], role.TENCENTCLOUD_SECRETID)
  assert.equal(fields['x-cos-security-token'], role.TENCENTCLOUD_SESSIONTOKEN)
  const policy = JSON.parse(Buffer.from(fields.policy, 'base64').toString('utf8'))
  assert.ok(policy.conditions.some(condition => condition.key === fields.key))
  assert.ok(policy.conditions.some(condition => JSON.stringify(condition) === '["content-length-range",1,20000000]'))
  assert.ok(!JSON.stringify(slot).includes(role.TENCENTCLOUD_SECRETKEY))
  const nextRole = { ...role, TENCENTCLOUD_SECRETID: 'fixture-role-next' }
  const { slots: [replayed] } = await call(reserve, input, mutation('reserve'), { environment: JSON.stringify(nextRole) })
  assert.equal(replayed.imageId, slot.imageId)
  assert.equal(replayed.formFields['q-ak'], nextRole.TENCENTCLOUD_SECRETID)
  Object.assign(process.env, role)
  assert.deepEqual(await call(reserve, input, mutation('reserve')), { slots: [slot] })

  const completeInput = { draftId: input.draftId, imageId: slot.imageId }
  await fail(event(complete, { ...completeInput, objectKey: fields.key }, mutation('forged-key')), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'input', reason: 'unknown_field' }],
  })
  await fail(event(complete, completeInput, mutation('not-uploaded')), { code: 'MEDIA_INVALID', retryable: false }, role)
  cosObjects.set(`/${fields.key}`, input.images[0].sizeBytes)
  failCosCopy = true
  await fail(event(complete, completeInput, mutation('complete')), unavailable, role)
  failCosCopy = false
  const ready = { imageId: slot.imageId, state: 'ready', expiresAtMs: now + 86_400_000 }
  assert.deepEqual(await call(complete, completeInput, mutation('complete'), role), ready)
  assert.deepEqual(await call(complete, completeInput, mutation('complete')), ready)
  assert.deepEqual(await call(reserve, input, mutation('reserve')), {
    slots: [{ localImageId: 'one', imageId: slot.imageId, uploaded: true, expiresAtMs: ready.expiresAtMs }],
  })
  const cancelInput = { draftId: input.draftId, imageIds: [slot.imageId] }
  const cancelled = { cancelledImageIds: [slot.imageId] }
  assert.deepEqual(await call(cancel, cancelInput, mutation('cancel')), cancelled)
  assert.deepEqual(await call(cancel, cancelInput, mutation('cancel')), cancelled)
  await fail(event(complete, completeInput, mutation('cancelled')), { code: 'UPLOAD_EXPIRED', retryable: false }, role)

  const sessionId = token => createHash('sha256').update('precision.identity.session.v1\0').update(token).digest('hex')
  const authorSessionId = sessionId(sessionToken)
  const authorSession = documents.get(`sessions/${authorSessionId}`)
  const { userId: ownerId } = authorSession
  const postId = 'fixture-image-post'
  const imageId = 'fixture-bound-image'
  const reportId = 'fixture-image-report'
  const contentDigest = 'd'.repeat(64)
  const setPost = state => documents.set(`posts/${postId}`, {
    ...draft,
    _id: postId,
    ownerId,
    nickname: 'fixture',
    revision: 1,
    replyCount: 0,
    submittedAtMs: now,
    imageIds: [imageId],
    state,
    ...(state === 'published' ? { publishedAtMs: now, reviewPublication: { revision: 1, images: [{ imageId, contentDigest }], attachment: false } } : {}),
  })
  const variants = Object.fromEntries(['full', 'thumb'].map((variant) => {
    const key = `community-media/derived/fixture-grant/${variant}`
    const _id = storageKey('object', ENV, key)
    documents.set(`media_objects/${_id}`, { _id, environmentId: ENV, key, kind: 'derived', state: 'idle', cleanupAtMs: null })
    return [variant, { key, mime: 'image/png', sizeBytes: 100, contentDigest }]
  }))
  documents.set(`media_assets/${imageId}`, {
    _id: imageId,
    ownerId,
    draftId: 'fixture-bound-draft',
    localImageId: 'one',
    state: 'bound',
    cleanupAtMs: null,
    sealed: null,
    binding: { postId, revision: 1 },
    variants,
  })
  const publicInput = { postId, imageIds: [imageId], variant: 'thumb', view: 'public' }
  const mineInput = { ...publicInput, variant: 'full', view: 'mine' }
  const reportInput = { ...publicInput, view: 'report', reportId }
  const auth = { sessionToken }
  const assertGrant = (response, input, scope) => {
    assert.match(response.token, /^[\w-]{43}$/)
    assert.deepEqual(response, {
      token: response.token,
      expiresAtMs: now + 90_000,
      images: [{ imageId, url: `${mediaOrigin}/v1/community/image/${imageId}/${input.variant}` }],
    })
    const digest = createHash('sha256').update(response.token).digest('hex')
    assert.deepEqual(documents.get(`image_grants/${digest}`), {
      _id: digest,
      postId,
      imageIds: [imageId],
      revision: 1,
      variant: input.variant,
      view: input.view,
      expiresAtMs: response.expiresAtMs,
      ...scope,
    })
    assert.ok(!JSON.stringify([...documents]).includes(response.token))
  }

  setPost('pending')
  await fail(event(grant, publicInput), missing)
  await fail(event(grant, mineInput), required)
  assertGrant(await call(grant, mineInput, auth), mineInput, { sessionId: authorSessionId, userId: ownerId })
  process.env.WX_OPENID = 'fixture-other-media-user'
  await fail(event(grant, mineInput, auth), required)
  await fail(event(grant, mineInput, { sessionToken: other.sessionToken }), missing)
  setPost('published')
  await fail(event(grant, reportInput, { sessionToken: other.sessionToken }), forbidden)
  const otherSessionId = sessionId(other.sessionToken)
  const { userId: maintainerId } = documents.get(`sessions/${otherSessionId}`)
  documents.set(`maintainers/${maintainerId}`, { _id: maintainerId, enabled: true })
  const proof = { targetType: 'post', targetId: postId }
  documents.set(`reports/${reportId}`, { _id: reportId, ...proof, targetId: 'another-post' })
  await fail(event(grant, reportInput, { sessionToken: other.sessionToken }), missing)
  documents.set(`reports/${reportId}`, { _id: reportId, ...proof })
  const caseId = moderationCaseId(proof)
  documents.set(`report_cases/${caseId}`, { _id: caseId, ...proof, targetRevision: 1, state: 'pending' })
  assertGrant(await call(grant, reportInput, { sessionToken: other.sessionToken }), reportInput, {
    sessionId: otherSessionId,
    userId: maintainerId,
    reportId,
  })
  documents.set(`maintainers/${maintainerId}`, { _id: maintainerId, enabled: false })
  await fail(event(grant, reportInput, { sessionToken: other.sessionToken }), forbidden)
  setPost('published')
  assertGrant(await call(grant, publicInput, auth), publicInput, {})
  delete process.env.WX_OPENID
  assertGrant(await call(grant, publicInput), publicInput, {})
  await fail(event(grant, { ...publicInput, imageIds: ['../private-image'] }), { code: 'BAD_REQUEST', retryable: false })
  process.env.WX_OPENID = OPENID
  documents.set(`sessions/${authorSessionId}`, { ...authorSession, expiresAtMs: now })
  await fail(event(grant, mineInput, auth), required)
  await fail(reserveEvent, required, role)
  documents.set(`sessions/${authorSessionId}`, authorSession)
  await call('identity.close', {}, auth)
  await fail(event(grant, mineInput, auth), required)
  setPost('takenDown')
  await fail(event(grant, publicInput), missing)
  setPost('deleted')
  await fail(event(grant, publicInput), missing)
  assert.equal(active.size, 0)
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
  await smokeAuthorReads(draft, first, second, sessionToken)
  await smokeRanking(sessionToken)
  await smokeModeration(first, second, reply.reply.replyId)
  await smokeTopicWrites(draft)
  await smokeTopicReads()
  await smokeMedia(draft)
  assert.ok(!JSON.stringify([...documents]).includes(OPENID))
  richSmoke = true
  await smokeRichCommunity({
    require,
    scope: { appId: APPID, environmentId: ENV },
    call,
    fail,
    event,
    documents,
    now: () => now,
    advance: ms => now += ms,
    setMain: value => main = value,
    invoke: request => main(request),
    reload: () => main = loadEntrypoint(),
    setReview: ({ rejected, unavailable }) => {
      rejectText = rejected
      unavailableText = unavailable
    },
    failReceipt: value => rejectReceipt = value,
    loseReceiptResponseAfterReview: text => loseAcceptedText = text,
    initialOpenId: OPENID,
    role,
    cosObjects,
  })
  assert.equal(active.size, 0)
  if (process.argv.length === 6) {
    richSmoke = false
    const [, , , deployedPath, oldClientPath, newClientPath] = process.argv
    await smokeWechatEnvelope({
      candidate: loadEntrypoint(),
      deployedPath,
      oldClientPath,
      newClientPath,
      databaseRequest: transport.request,
      documents,
      actions,
      now: () => now,
    })
    assert.equal(active.size, 0)
  }
  process.stdout.write('precision_business package smoke passed\n')
}

void smoke().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exitCode = 1
})
