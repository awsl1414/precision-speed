import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { cloudbaseMediaRunner, nodeCloudbaseMediaCollections } from '../../server/adapters/cloudbase/business/media-database.ts'
import { storageKey } from '../../server/adapters/cloudbase/business/media-records.ts'
import { createCloudbaseMediaStore } from '../../server/adapters/cloudbase/business/media-store.ts'

assert.equal(process.version, 'v24.11.1')
assert.ok(process.argv[2], '传入使用业务运行时锁文件安装过依赖的目录')
const require = createRequire(resolve(process.argv[2], 'package.json'))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
const { EJSON } = require('bson')
assert.equal(require('@cloudbase/node-sdk/package.json').version, '3.17.2')
assert.equal(require('@cloudbase/database/package.json').version, '1.5.1')
assert.equal(require('wx-server-sdk/package.json').version, '4.0.2')

const scope = { appId: 'wx-fixture', environmentId: 'fixture-media-env' }
const key = 'community-media/staging/smoke'
const objectId = storageKey('object', scope.environmentId, key)
const active = new Map()
const actions = []
let docs = new Map()
let serial = 0
let nextCommitError
let duplicateInsert = false

transport.request = async ({ params }) => {
  const { action, transactionId, collectionName, query, data, order, projection, limit } = params
  actions.push(action)
  if (action === 'database.startTransaction') {
    const id = String(++serial)
    active.set(id, new Map(docs))
    return { transactionId: id }
  }
  if (action === 'database.abortTransaction') {
    active.delete(transactionId)
    return {}
  }
  if (action === 'database.commitTransaction') {
    const error = nextCommitError
    nextCommitError = undefined
    if (error === 'DATABASE_TRANSACTION_CONFLICT') {
      return { code: error }
    }
    docs = active.get(transactionId)
    active.delete(transactionId)
    return error ? { code: error } : {}
  }

  const filter = query && EJSON.parse(query)
  if (!transactionId) {
    assert.equal(action, 'database.getDocument')
    assert.equal(limit, 2)
    const isObject = collectionName === 'media_objects'
    const field = collectionName === 'image_grants' ? 'expiresAtMs' : 'cleanupAtMs'
    assert.deepEqual(Object.entries(EJSON.parse(order)), [[field, 1], ['_id', 1]])
    assert.deepEqual(EJSON.parse(projection), { _id: 1, [field]: 1, ...(isObject ? { key: 1 } : {}) })
    assert.deepEqual(filter.$and, [{ [field]: { $gte: 0 } }, { [field]: { $lte: 200 } }])
    if (isObject) {
      assert.equal(filter.environmentId, scope.environmentId)
      assert.equal(filter.state, 'scheduled')
      const object = docs.get(`${collectionName}/${objectId}`)
      return { data: { list: [EJSON.stringify({ _id: objectId, key, cleanupAtMs: object.cleanupAtMs })] } }
    }
    if (collectionName === 'media_assets') {
      assert.ok(['reserved', 'ready', 'retired'].includes(filter.state))
    }
    return { data: { list: [] } }
  }

  const pending = active.get(transactionId)
  assert.ok(pending)
  if (action === 'database.getDocument') {
    const document = pending.get(`${collectionName}/${filter._id}`)
    return { data: { list: document ? [EJSON.stringify(document)] : [] } }
  }
  if (action === 'database.insertDocument') {
    if (duplicateInsert) {
      duplicateInsert = false
      return { code: 'DATABASE_DUPLICATE_WRITE', message: 'fixture duplicate' }
    }
    const [document] = data.map(item => EJSON.parse(item))
    assert.equal(document._id, objectId)
    pending.set(`${collectionName}/${document._id}`, document)
    return { data: { insertedIds: [document._id] } }
  }
  const address = `${collectionName}/${filter._id}`
  assert.ok(pending.has(address))
  if (action === 'database.modifyDocument') {
    assert.equal(params.merge, false)
    const replacement = EJSON.parse(data)
    assert.equal(Object.hasOwn(replacement, '_id'), false)
    pending.set(address, { ...replacement, _id: filter._id })
    return { data: { updated: 1 } }
  }
  assert.equal(action, 'database.removeDocument')
  pending.delete(address)
  return { data: { deleted: 1 } }
}

const nodeSdk = require('@cloudbase/node-sdk')
const wxSdk = require('wx-server-sdk')

const configuration = { env: scope.environmentId, secretId: 'fixture-id', secretKey: 'fixture-key' }
wxSdk.init(configuration)
const endpoints = [
  { name: 'wx-server-sdk', database: wxSdk.database({ throwOnNotFound: false }), adapt: tx => tx },
  { name: '@cloudbase/node-sdk', database: nodeSdk.init(configuration).database(), adapt: nodeCloudbaseMediaCollections },
]

async function main() {
  for (const { name, database, adapt } of endpoints) {
    const getDatabase = () => database
    const store = createCloudbaseMediaStore({ scope, getDatabase, runTransaction: cloudbaseMediaRunner(getDatabase, adapt) })
    duplicateInsert = true
    nextCommitError = 'DATABASE_TRANSACTION_CONFLICT'
    const countBefore = serial
    await store.transaction(async (tx) => {
      assert.equal(await tx.getObject(key), null)
      await tx.putObject({ kind: 'staging', key, cleanupAtMs: 100, safeAfterMs: 0, cleanupPaused: false })
    })
    assert.equal(serial, countBefore + 3)
    assert.ok(actions.includes('database.abortTransaction'))

    nextCommitError = 'FIXTURE_COMMIT_RESPONSE_LOST'
    const beforeUnknown = serial
    await assert.rejects(store.transaction(tx => tx.putObject({ kind: 'staging', key, cleanupAtMs: 200, safeAfterMs: 0 })), { code: nextCommitError })
    assert.equal(serial, beforeUnknown + 1)
    const row = await store.transaction(tx => tx.getObject(key))
    assert.deepEqual(row, { kind: 'staging', key, cleanupAtMs: 200, safeAfterMs: 0 })
    assert.deepEqual(await store.scanCleanup({ nowMs: 200, limit: 2 }), [{ kind: 'object', id: key }])
    await store.transaction(tx => tx.deleteObject(key))
    assert.equal(await store.transaction(tx => tx.getObject(key)), null)
    assert.equal(active.size, 0)
    process.stdout.write(`${name} ${process.version} 媒体存储传输替身通过\n`)
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? String(error)}\n`)
  process.exitCode = 1
})
