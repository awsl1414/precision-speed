import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createRequire } from 'node:module'
import process from 'node:process'

const require = createRequire(new URL('../../server/adapters/cloudbase/dist/precision_business/index.js', import.meta.url))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
const { EJSON } = require('bson')

const OPENID = 'fixture-trusted-openid'
const APPID = 'wx-fixture-app'
const ENV = 'fixture-community-env'
const now = Date.now()
Object.assign(process.env, {
  PRECISION_WX_APPID: APPID,
  CLOUDBASE_ENV: ENV,
  ALLOW_WX_DEVTOOLS: 'false',
  IDENTITY_HASH_KEY: Buffer.alloc(32, 1).toString('base64url'),
  CURSOR_SIGNING_KEY: Buffer.alloc(32, 2).toString('base64url'),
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
  assert.equal(params.merge, false)
  assert.equal(params.upsert, true)
  assert.ok(working.has(`${collectionName}/${filter._id}`))
  const replacement = EJSON.parse(data)
  assert.ok(!Object.hasOwn(replacement, '_id'))
  working.set(`${collectionName}/${filter._id}`, { ...replacement, _id: filter._id })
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

const { main } = require('./index.js')

async function call(op, input, extras = {}) {
  const result = await main({ v: 1, op, input, OPENID: 'forged-openid', ...extras })
  assert.ok(result.ok, JSON.stringify(result))
  return result.data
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
  assert.ok(!JSON.stringify([...documents]).includes(OPENID))
  process.stdout.write('precision_business package smoke passed\n')
}

void smoke().catch((error) => {
  process.stderr.write(`${error.stack ?? error}\n`)
  process.exitCode = 1
})
