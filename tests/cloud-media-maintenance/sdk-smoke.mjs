import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { cloudbaseCommunityTransaction } from '../../server/adapters/cloudbase/business/community-store.ts'
import { cloudbaseMediaRunner } from '../../server/adapters/cloudbase/business/media-database.ts'
import { cloudbaseMediaTransaction } from '../../server/adapters/cloudbase/business/media-store.ts'
import { createCloudbaseImageReviewStore, withCloudbaseImageReviewSubmissionTransaction } from '../../server/adapters/cloudbase/media-maintenance/index.ts'
import { imageReviewTraceKey, imageReviewWorkId, imageReviewWorkKind, stagePostImageReview } from '../../server/modules/community-media-review/index.ts'
import { databaseFixture } from './database.ts'

assert.equal(process.version, 'v24.11.1')
assert.ok(process.argv[2], '传入使用业务运行时锁文件安装过依赖的目录')
const require = createRequire(resolve(process.argv[2], 'package.json'))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
const { EJSON } = require('bson')
assert.equal(require('@cloudbase/node-sdk/package.json').version, '3.17.2')
assert.equal(require('@cloudbase/database/package.json').version, '1.5.1')
assert.equal(require('wx-server-sdk/package.json').version, '4.0.2')

const db = databaseFixture()
const scope = { appId: 'wx-fixture', environmentId: 'fixture-review-env' }
const target = { postId: 'sdk-post', revision: 1, imageId: 'sdk-image' }
const workId = imageReviewWorkId(target)
const traceId = 'trace.sdk'
const traceKey = imageReviewTraceKey(scope.appId, traceId)
const digest = createHash('sha256').update('fixture').digest('hex')
const active = new Map()
const requests = []
let nextError
let duplicateInsert = false
let commitFailure

transport.request = async ({ params }) => {
  const { action, collectionName, transactionId, query, order, projection, data, limit } = params
  const filter = query && EJSON.parse(query)
  requests.push({ action, collectionName, transactionId, filter, order, projection, data, limit })
  if (action === 'database.startTransaction') {
    const id = String(db.attempts() + 1)
    active.set(id, db.begin())
    return { transactionId: id }
  }
  if (action === 'database.abortTransaction') {
    active.delete(transactionId)
    return {}
  }
  if (action === 'database.commitTransaction') {
    const failure = commitFailure
    commitFailure = undefined
    if (failure === 'DATABASE_TRANSACTION_CONFLICT') {
      return { code: failure, message: 'synthetic conflict' }
    }
    await active.get(transactionId).commit()
    active.delete(transactionId)
    return failure ? { code: failure, message: 'synthetic lost response' } : {}
  }
  if (!transactionId) {
    assert.equal(action, 'database.getDocument')
    assert.equal(limit, 50)
    const sort = Object.keys(EJSON.parse(order))
    const field = sort[0]
    assert.deepEqual(Object.entries(EJSON.parse(order)), [[field, 1], ['_id', 1]])
    assert.deepEqual(EJSON.parse(projection), { _id: 1, [field]: 1 })
    assert.equal(filter.appId, scope.appId)
    if (collectionName === 'moderation_inbox') {
      assert.equal(Object.hasOwn(filter, 'environmentId'), false)
    }
    else {
      assert.equal(filter.environmentId, scope.environmentId)
    }
    if (collectionName === 'work_items') {
      assert.equal(filter.kind, imageReviewWorkKind)
    }
    assert.deepEqual(filter.$and, [{ [field]: { $gte: 0 } }, { [field]: { $lte: 500 } }])
    const row = db.row(collectionName, collectionName === 'work_items' ? workId : traceKey)
    return { data: { list: row && row.state === filter.state && row[field] <= 500 ? [EJSON.stringify({ _id: row._id, [field]: row[field] })] : [] } }
  }
  const collection = active.get(transactionId).raw.collection(collectionName)
  if (action === 'database.insertDocument') {
    if (duplicateInsert) {
      duplicateInsert = false
      return { code: 'DATABASE_DUPLICATE_WRITE', message: 'synthetic duplicate' }
    }
    const [row] = data.map(value => EJSON.parse(value))
    const { id } = await collection.add(row)
    return { data: { insertedIds: [id] } }
  }
  const document = collection.doc(filter._id)
  if (action === 'database.getDocument') {
    if (nextError) {
      const code = nextError
      nextError = undefined
      return { code, message: 'synthetic read error' }
    }
    const { data } = await document.get()
    return { data: { list: data === null ? [] : [EJSON.stringify(data)] } }
  }
  if (action === 'database.modifyDocument') {
    const payload = EJSON.parse(data)
    if (collectionName === 'moderation_inbox') {
      assert.equal(params.merge, true)
      assert.deepEqual(Object.keys(payload.$set).sort(), ['nextRunAtMs', 'state'])
      return { data: await document.update(payload.$set) }
    }
    assert.equal(params.merge, false)
    return { data: await document.set(payload) }
  }
  assert.equal(action, 'database.removeDocument')
  return { data: await document.remove() }
}

const configuration = { env: scope.environmentId, secretId: 'fixture-id', secretKey: 'fixture-key', retries: 0 }
const wx = require('wx-server-sdk')

wx.init(configuration)
const wxDb = wx.database({ throwOnNotFound: false })
const nodeSdk = require('@cloudbase/node-sdk')

const database = nodeSdk.init(configuration).database()
const store = createCloudbaseImageReviewStore({ scope, getDatabase: () => database })
const submitInWx = cloudbaseMediaRunner(() => wxDb, raw => raw)

async function main() {
  db.seed('media_assets', target.imageId, {
    ownerId: 'owner',
    draftId: 'draft',
    localImageId: 'local',
    state: 'bound',
    cleanupAtMs: null,
    binding: { postId: target.postId, revision: 1 },
    sealed: { key: 'community-media/sealed/fixture', etag: 'etag', sizeBytes: 100 },
  })

  duplicateInsert = true
  commitFailure = 'DATABASE_TRANSACTION_CONFLICT'
  const before = db.attempts()
  await submitInWx(raw => withCloudbaseImageReviewSubmissionTransaction(raw, {
    scope,
    community: cloudbaseCommunityTransaction(raw),
    media: cloudbaseMediaTransaction(raw, scope),
  }, async (tx) => {
    assert.equal(await tx.getWork(workId), null)
    await stagePostImageReview(tx, {
      mode: 'submit',
      ...target,
      ownerId: 'owner',
      openId: 'wx-open-id',
      expectedRevision: 0,
      submittedAtMs: 300,
      imageIds: [target.imageId],
      submissionDigest: digest,
    })
    assert.equal((await tx.getWork(workId)).state, 'pending')
  }))
  assert.equal(db.attempts(), before + 3)
  assert.equal(requests.filter(({ action }) => action === 'database.abortTransaction').length, 2)
  assert.deepEqual(await store.scanDue({ nowMs: 500, limit: 50 }), [{ kind: 'work', id: workId }])

  const emptyKey = 'a'.repeat(64)
  assert.equal(await store.transaction(tx => tx.getInbox(emptyKey)), null)
  nextError = 'DOCUMENT_NOT_FOUND'
  assert.equal(await store.transaction(tx => tx.getInbox(emptyKey)), null)
  for (const code of ['DATABASE_COLLECTION_NOT_EXIST', 'PERMISSION_DENIED']) {
    nextError = code
    const beforeRead = db.attempts()
    await assert.rejects(store.transaction(tx => tx.getInbox(emptyKey)), { code })
    assert.equal(db.attempts(), beforeRead + 1)
  }

  db.seed('moderation_inbox', traceKey, {
    appId: scope.appId,
    traceId,
    state: 'pending',
    nextRunAtMs: 310,
    receivedAtMs: 310,
    purgeAtMs: 400,
    result: { version: 2, errorCode: 0, suggest: 'pass' },
  })
  assert.deepEqual(await store.scanDue({ nowMs: 500, limit: 50 }), [{ kind: 'work', id: workId }, { kind: 'inbox', id: traceKey }])
  commitFailure = 'DATABASE_TRANSACTION_CONFLICT'
  const beforeConflict = db.attempts()
  await store.transaction(async (tx) => {
    const pending = await tx.getWork(workId)
    await tx.putWork({ ...pending, state: 'processing', leaseVersion: 1, nextRunAtMs: 450 })
    assert.equal((await tx.getWork(workId)).state, 'processing')
  })
  assert.equal(db.attempts(), beforeConflict + 2)
  commitFailure = 'NETWORK_ERROR'
  const beforeUnknown = db.attempts()
  await assert.rejects(store.transaction(async (tx) => {
    const pending = await tx.getWork(workId)
    const { openId, nextRunAtMs, leaseVersion, ...kept } = pending
    assert.equal(openId, 'wx-open-id')
    assert.equal(nextRunAtMs, 450)
    assert.equal(leaseVersion, 1)
    await tx.putWork({ ...kept, state: 'cancelled', purgeAtMs: 499 })
    await tx.updateInbox(traceKey, { state: 'archived', nextRunAtMs: 450 })
  }), { code: 'NETWORK_ERROR' })
  assert.equal(db.attempts(), beforeUnknown + 1)
  const stored = db.row('work_items', workId)
  assert.equal(stored.state, 'cancelled')
  assert.equal(Object.hasOwn(stored, 'openId'), false)
  assert.deepEqual(db.row('moderation_inbox', traceKey).result, { version: 2, errorCode: 0, suggest: 'pass' })
  assert.deepEqual(await store.purgeExpired({ nowMs: 500, limit: 50 }), { scanned: 2, removed: 2 })
  assert.equal(active.size, 0)
  process.stdout.write(`wx-server-sdk 4.0.2 和 @cloudbase/node-sdk 3.17.2 在 ${process.version} 的审核事务传输替身通过\n`)
}

main().catch((error) => {
  process.stderr.write(`${error.stack ?? String(error)}\n`)
  process.exitCode = 1
})
