import type { CosMode, ImageDocuments, Row } from './image-fixture.ts'
import assert from 'node:assert/strict'
import process from 'node:process'
import { cosFixture, cosObjectPath, cosOrigin, environmentId } from './image-fixture.ts'

type Mode = 'normal' | 'missingCollection' | 'rejectCommit' | 'loseCommitResponse'

const databasePath = '/v1/database/instances/(default)/databases/(default)'
const collectionPath = `${databasePath}/collections/moderation_inbox/documents`
const transactionsPath = `${databasePath}/transactions`
const rows = new Map<string, Row>()
const transactions = new Map<string, { rows: Map<string, Row>, writes: Map<string, Row>, version: number, images?: ImageDocuments }>()
let transactionCount = 0
let version = 0
let mode: Mode = 'normal'
let requests: string[] = []
let cosRequests: string[] = []
let images: ImageDocuments = {}
let cosMode: CosMode = 'normal'

process.on('message', (message: { mode?: Mode, images?: ImageDocuments, cosMode?: CosMode, inspectImages?: boolean }) => {
  mode = message.mode ?? mode
  images = message.images ?? images
  cosMode = message.cosMode ?? cosMode
  process.send?.({ rows: [...rows.values()], requests, ...(message.inspectImages && { cosRequests, openTransactions: transactions.size }) })
  requests = []
  cosRequests = []
})

function json(status: number, body: object) {
  return Response.json(body, { status })
}

function fail(status: number, code: string) {
  return json(status, { code, message: 'private-sdk-diagnostics', request_id: 'test-request' })
}

function fromExtendedJson(data: string): unknown {
  return JSON.parse(data, (_field, value) => {
    const number = value?.$numberInt ?? value?.$numberLong ?? value?.$numberDouble
    return typeof number === 'string' ? Number(number) : value
  })
}

globalThis.fetch = async (input, options) => {
  const url = new URL(String(input))
  if (url.href === 'http://metadata.tencentyun.com/latest/meta-data/app-id') {
    return new Response('local-fixture')
  }
  const method = options?.method
  const path = url.pathname
  const authorization = new Headers(options?.headers).get('authorization') ?? ''
  if (url.origin === cosOrigin) {
    assert.equal(method, 'GET')
    assert.equal(transactions.size, 0)
    assert.ok(path === `${cosObjectPath}/full` || path === `${cosObjectPath}/thumb`)
    assert.equal(url.search, '')
    assert.equal(options?.redirect, 'error')
    assert.match(authorization, /^q-sign-algorithm=sha1&q-ak=fixture-secret-id&/)
    assert.equal(new Headers(options?.headers).get('accept-encoding'), 'identity')
    cosRequests.push(path)
    return cosFixture(cosMode, path)
  }

  assert.equal(url.origin, `https://${environmentId}.api.tcloudbasegateway.com`)
  assert.match(authorization, /^TC3-HMAC-SHA256 Credential=fixture-secret-id\//)
  requests.push(`${method} ${path}`)

  if (path === transactionsPath && method === 'POST') {
    assert.deepEqual(JSON.parse(String(options?.body)), { envName: environmentId })
    assert.equal(url.search, '')
    const transactionId = `test-${++transactionCount}`
    transactions.set(transactionId, { rows: new Map(rows), writes: new Map(), version })
    return json(201, { transactionId })
  }

  if (path.startsWith(`${transactionsPath}/`) && method === 'POST') {
    assert.deepEqual(JSON.parse(String(options?.body)), { envName: environmentId })
    assert.equal(url.search, '')
    const [transactionId, action] = path.slice(transactionsPath.length + 1).split('/')
    const transaction = transactions.get(transactionId)
    assert.ok(transaction)
    if (action === 'rollback') {
      transactions.delete(transactionId)
      return new Response(null, { status: 204 })
    }
    assert.equal(action, 'commit')
    if (mode === 'rejectCommit') {
      return fail(503, 'DATABASE_TRANSACTION_FAIL')
    }
    if (transaction.writes.size && transaction.version !== version) {
      return fail(503, 'DATABASE_TRANSACTION_CONFLICT')
    }
    for (const [id, row] of transaction.writes) {
      rows.set(id, row)
      version++
    }
    if (mode === 'loseCommitResponse') {
      return json(200, { message: 'private-sdk-diagnostics' })
    }
    transactions.delete(transactionId)
    return new Response(null, { status: 204 })
  }

  if (path.startsWith(`${databasePath}/collections/`) && method === 'GET') {
    const segments = path.slice(`${databasePath}/collections/`.length).split('/')
    assert.equal(segments.length, 3)
    const [collection, resource, documentId] = segments
    assert.equal(resource, 'documents')
    assert.deepEqual([...url.searchParams.keys()], ['transactionId'])
    const transaction = transactions.get(url.searchParams.get('transactionId') ?? '')
    assert.ok(transaction)
    if (mode === 'missingCollection' || (collection !== 'moderation_inbox' && !(collection in images))) {
      return fail(404, 'DATABASE_COLLECTION_NOT_EXIST')
    }
    if (collection === 'moderation_inbox') {
      const row = transaction.rows.get(documentId)
      return row ? json(200, row) : fail(404, 'DOCUMENT_NOT_FOUND')
    }
    transaction.images ??= images
    const row = transaction.images[collection].find(({ _id }) => _id === documentId)
    return row
      ? new Response(JSON.stringify(row, (_key, value) => Number.isSafeInteger(value) ? { $numberLong: String(value) } : value), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      : fail(404, 'DOCUMENT_NOT_FOUND')
  }

  assert.equal(path, collectionPath)
  assert.equal(typeof options?.body, 'string')
  const body = fromExtendedJson(String(options?.body)) as {
    transactionId: string
    data: Row[] | { $set: Partial<Row> }
    query: { _id: string }
    upsert?: boolean
    replaceMode?: boolean
  }
  const transaction = transactions.get(body.transactionId)
  assert.ok(transaction)
  if (method === 'POST') {
    assert.ok(Array.isArray(body.data))
    const [row] = body.data
    if (transaction.rows.has(row._id)) {
      return fail(409, 'DATABASE_DUPLICATE_WRITE')
    }
    transaction.writes.set(row._id, row)
    return json(201, { insertedIds: [row._id] })
  }
  assert.equal(method, 'PATCH')
  assert.equal(body.upsert, false)
  assert.equal(body.replaceMode, false)
  const entry = transaction.rows.get(body.query._id)
  assert.ok(entry)
  assert.ok(!Array.isArray(body.data))
  assert.deepEqual(Object.keys(body.data.$set).sort(), ['conflict', 'state'])
  transaction.writes.set(entry._id, { ...entry, ...body.data.$set })
  return json(200, { matched: 1, updated: 1 })
}
