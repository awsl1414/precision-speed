import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { pngChunk } from '../../server/adapters/cloudbase/media-processing/tests/fixtures.ts'

assert.equal(process.version, 'v24.11.1')
assert.ok(process.argv[2], '传入已安装当前主机依赖的维护包解压目录')
const directory = resolve(process.argv[2])
const require = createRequire(resolve(directory, 'package.json'))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
const { EJSON } = require('bson')
assert.equal(require('@cloudbase/node-sdk/package.json').version, '3.17.2')
assert.equal(require('@cloudbase/database/package.json').version, '1.5.1')
assert.equal(require('sharp').versions.vips, '8.18.7')

Object.assign(process.env, {
  TENCENTCLOUD_RUNENV: 'SCF',
  TENCENTCLOUD_REGION: 'ap-shanghai',
  SCF_NAMESPACE: 'test',
  WX_APPID: 'wx-fixture',
  WX_APP_SECRET: 'fake-wechat-secret',
  CLOUDBASE_ENV: 'fixture-env',
  COS_BUCKET: 'fixture-bucket-1250000000',
  COS_REGION: 'ap-shanghai',
  MEDIA_ORIGIN: 'https://media.invalid',
  MEDIA_REVIEW_ROLE_ARN: 'qcs::cam::uin/10001:roleName/OnlyReview',
  MEDIA_FUNCTION_TIMEOUT_MS: '30000',
  MEDIA_FUNCTION_RESERVE_MS: '1000',
  MEDIA_REVIEW_LEASE_MS: '30000',
  MEDIA_OBJECT_LEASE_MS: '30000',
})
delete process.env.MEDIA_INSPECTION_EXCLUSIVE_BUCKET
delete process.env.MEDIA_INSPECTION_EXCLUSIVE_PREFIXES

const inspectionCollection = 'media_inspection_cursors'
const prefix = 'community-media/sealed/'
const marker = `${prefix}路径/空格 %2F+`
let cursor
let cursorDenied = false

globalThis.fetch = async () => assert.fail('空队列不应请求 COS、STS 或微信')
const queries = []
transport.request = async ({ config, params }) => {
  queries.push({ config, params })
  assert.equal(config.envName, 'fixture-env')
  assert.equal(config.retries, 0)
  if (params.collectionName === inspectionCollection) {
    if (cursorDenied) {
      return { code: 'PERMISSION_DENIED', message: `private failure ${marker}` }
    }
    if (params.action === 'database.insertDocument') {
      assert.equal(cursor, undefined)
      assert.equal(params.data.length, 1)
      cursor = EJSON.parse(params.data[0])
      return { data: { insertedIds: [cursor._id] } }
    }
    const filter = EJSON.parse(params.query)
    if (params.action === 'database.getDocument') {
      assert.equal(params.limit, 1)
      assert.deepEqual(Object.keys(filter), ['_id'])
      return { data: { list: cursor?._id === filter._id ? [EJSON.stringify(cursor)] : [] } }
    }
    assert.equal(params.action, 'database.modifyDocument')
    assert.equal(filter.version, cursor.version)
    assert.equal(filter.prefix, prefix)
    cursor = { ...cursor, ...EJSON.parse(params.data).$set }
    return { data: { updated: 1 } }
  }
  assert.equal(params.action, 'database.getDocument')
  assert.equal(params.limit, 50)
  return { data: { list: [] } }
}

function context(name) {
  return {
    time_limit_in_ms: 30_000,
    TENCENTCLOUD_SECRETID: `${name}-id`,
    TENCENTCLOUD_SECRETKEY: `${name}-secret`,
    TENCENTCLOUD_SESSIONTOKEN: `${name}-token`,
  }
}

async function freshMain(scenario) {
  const url = pathToFileURL(resolve(directory, 'maintenance.mjs'))
  url.searchParams.set('fixture', scenario)
  return (await import(url.href)).main
}

async function smokeInspection() {
  const { COS_BUCKET: bucket } = process.env
  for (const [scenario, exclusiveBucket, prefixes] of [
    ['empty', bucket, ''],
    ['unknown-prefix', bucket, `${prefix},community-media/other/`],
    ['duplicate-prefix', bucket, `${prefix},${prefix}`],
    ['wrong-bucket', 'other-bucket-1250000000', prefix],
  ]) {
    process.env.MEDIA_INSPECTION_EXCLUSIVE_BUCKET = exclusiveBucket
    process.env.MEDIA_INSPECTION_EXCLUSIVE_PREFIXES = prefixes
    const main = await freshMain(scenario)
    const start = queries.length
    const report = await main({}, context(scenario), Date.now())
    assert.equal(report.status, 'completed')
    assert.deepEqual(report.diagnostics, [])
    assert.equal(queries.slice(start).some(({ params }) => params.collectionName === inspectionCollection), false)
  }

  process.env.MEDIA_INSPECTION_EXCLUSIVE_BUCKET = bucket
  process.env.MEDIA_INSPECTION_EXCLUSIVE_PREFIXES = prefix
  const requested = []
  globalThis.fetch = async (input, options) => {
    const url = new URL(input)
    assert.equal(url.host, `${bucket}.cos.ap-shanghai.myqcloud.com`)
    assert.equal(options.method, 'GET')
    assert.equal(url.searchParams.get('prefix'), prefix)
    assert.equal(url.searchParams.get('max-keys'), '50')
    const requestedMarker = url.searchParams.get('marker')
    requested.push(requestedMarker)
    const page = requestedMarker === null
      ? `<IsTruncated>true</IsTruncated><Contents><Key>${encodeURIComponent(marker)}</Key></Contents><NextMarker>${encodeURIComponent(marker)}</NextMarker>`
      : '<IsTruncated>false</IsTruncated>'
    return new Response(`<ListBucketResult><Name>${bucket}</Name><EncodingType>url</EncodingType>${page}</ListBucketResult>`)
  }
  const main = await freshMain('enabled')
  cursorDenied = true
  const denied = await main({}, context('denied'), Date.now())
  assert.deepEqual(denied.diagnostics, ['inspectionFailed'])
  assert.deepEqual(requested, [])
  cursorDenied = false

  for (const expected of [marker, null, marker]) {
    const oldVersion = cursor?.version
    const report = await main({}, context('enabled'), Date.now())
    assert.deepEqual(report.inspection, { pages: 1, observed: 0 })
    assert.deepEqual(report.diagnostics, [])
    assert.equal(cursor.marker, expected)
    assert.notEqual(cursor.version, oldVersion)
  }
  assert.deepEqual(requested, [null, marker, null])
}

async function smoke() {
  const { main } = require('./index.js')

  for (const name of ['first', 'second']) {
    const start = queries.length
    const report = await main({ CLOUDBASE_ENV: 'other-env' }, context(name))
    assert.equal(report.status, 'completed')
    assert.deepEqual(report.diagnostics, [])
    assert.deepEqual(report.review, { handled: 0, diagnostics: [] })
    const called = queries.slice(start)
    assert.ok(called.length > 0 && called.every(({ config }) => config.secretId === `${name}-id` && config.sessionToken === `${name}-token`))
    assert.ok(['work_items', 'moderation_inbox', 'moderation_traces', 'media_objects', 'media_assets', 'image_grants'].every(
      name => called.some(({ params }) => params.collectionName === name),
    ))
    assert.equal(called.some(({ params }) => params.collectionName === inspectionCollection), false)
  }

  await smokeInspection()

  const bytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 10, 20, 30, 255]))),
    pngChunk('IEND'),
  ])
  const child = fork(resolve(directory, 'sanitize.mjs'), [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  try {
    const outcome = await new Promise((resolve, reject) => {
      child.once('message', resolve)
      child.once('error', reject)
      child.once('close', code => reject(new Error(`净化子进程提前退出 ${code}`)))
      child.send(bytes)
    })
    assert.equal(outcome.outcome, 'sanitized')
    assert.ok(Buffer.isBuffer(outcome.variants.full.bytes))
    assert.equal(outcome.variants.thumb.metadata.mime, 'image/png')
  }
  finally {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        child.once('close', resolve)
        child.kill('SIGKILL')
      })
    }
  }
}

void smoke()
