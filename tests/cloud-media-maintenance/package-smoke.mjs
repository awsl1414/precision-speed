import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { fork } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import process from 'node:process'
import { deflateSync } from 'node:zlib'
import { pngChunk } from '../../server/adapters/cloudbase/media-processing/tests/fixtures.ts'

assert.equal(process.version, 'v24.11.1')
assert.ok(process.argv[2], '传入已安装当前主机依赖的维护包解压目录')
const directory = resolve(process.argv[2])
const require = createRequire(resolve(directory, 'package.json'))
const transport = require('@cloudbase/node-sdk/dist/utils/tcbapirequester.js')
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

globalThis.fetch = async () => assert.fail('空队列不应请求 COS、STS 或微信')
const queries = []
transport.request = async ({ config, params }) => {
  queries.push({ config, params })
  assert.equal(params.action, 'database.getDocument')
  assert.equal(params.limit, 50)
  assert.equal(config.envName, 'fixture-env')
  assert.equal(config.retries, 0)
  return { data: { list: [] } }
}

async function smoke() {
  const { main } = require('./index.js')

  for (const name of ['first', 'second']) {
    const start = queries.length
    const report = await main({ CLOUDBASE_ENV: 'other-env' }, {
      time_limit_in_ms: 30_000,
      TENCENTCLOUD_SECRETID: `${name}-id`,
      TENCENTCLOUD_SECRETKEY: `${name}-secret`,
      TENCENTCLOUD_SESSIONTOKEN: `${name}-token`,
    })
    assert.equal(report.status, 'completed')
    assert.deepEqual(report.diagnostics, [])
    assert.deepEqual(report.review, { handled: 0, diagnostics: [] })
    const called = queries.slice(start)
    assert.ok(called.length > 0 && called.every(({ config }) => config.secretId === `${name}-id` && config.sessionToken === `${name}-token`))
    assert.ok(['work_items', 'moderation_inbox', 'moderation_traces', 'media_objects', 'media_assets', 'image_grants'].every(
      name => called.some(({ params }) => params.collectionName === name),
    ))
  }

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
