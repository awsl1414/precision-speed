import assert from 'node:assert/strict'
import process from 'node:process'

interface Row {
  _id: string
  [field: string]: unknown
}

type Mode = 'normal' | 'missingCollection' | 'rejectCommit' | 'loseCommitResponse'

const collectionPath = '/v1/database/instances/(default)/databases/(default)/collections/moderation_inbox/documents'
const transactionsPath = '/v1/database/instances/(default)/databases/(default)/transactions'
const rows = new Map<string, Row>()
const transactions = new Map<string, { rows: Map<string, Row>, writes: Map<string, Row>, version: number }>()
let transactionCount = 0
let version = 0
let mode: Mode = 'normal'
let requests: string[] = []

process.on('message', (message: { mode?: Mode }) => {
  mode = message.mode ?? mode
  process.send?.({ rows: [...rows.values()], requests })
  requests = []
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
  assert.equal(url.origin, 'https://fixture-env.api.tcloudbasegateway.com')
  const authorization = new Headers(options?.headers).get('authorization')
  assert.match(authorization ?? '', /^TC3-HMAC-SHA256 Credential=fixture-secret-id\//)
  const method = options?.method
  const path = url.pathname
  requests.push(`${method} ${path}`)

  if (path === transactionsPath && method === 'POST') {
    const transactionId = `test-${++transactionCount}`
    transactions.set(transactionId, { rows: new Map(rows), writes: new Map(), version })
    return json(201, { transactionId })
  }

  if (path.startsWith(`${transactionsPath}/`) && method === 'POST') {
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

  if (path.startsWith(`${collectionPath}/`) && method === 'GET') {
    const transaction = transactions.get(url.searchParams.get('transactionId') ?? '')
    assert.ok(transaction)
    if (mode === 'missingCollection') {
      return fail(404, 'DATABASE_COLLECTION_NOT_EXIST')
    }
    const row = transaction.rows.get(path.slice(collectionPath.length + 1))
    return row ? json(200, row) : fail(404, 'DOCUMENT_NOT_FOUND')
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
