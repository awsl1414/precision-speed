import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 部署包验证通过 Node 自带的测试运行器启动独立进程。
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { mediaReviewInboxId } from '../../server/adapters/cloudbase/media-http/index.ts'
import { appId, encodingAESKey, encrypt, fixedMediaCiphertext, fixedMediaSignature, mediaEvent, nonce, postPath, sign, timestamp, token, traceId } from './fixture.ts'

const archive = process.env.MEDIA_HTTP_TEST_ARCHIVE
const origin = 'http://127.0.0.1:9000'

test('SCF ZIP 通过 bootstrap 启动并使用真实锁定 SDK 收件', { skip: !archive, timeout: 20000 }, async (t) => {
  assert.equal(process.version, 'v24.11.1')
  assert.ok(archive)
  const directory = mkdtempSync(join(tmpdir(), 'precision-media-http-web-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  execFileSync('unzip', ['-q', resolve(archive), '-d', directory])
  const bootstrap = join(directory, 'scf_bootstrap')
  assert.equal(statSync(bootstrap).mode & 0o777, 0o755)
  const fixture = new URL('./cloudbase-transport-fixture.ts', import.meta.url).href
  const environment = {
    PATH: process.env.PATH,
    PRECISION_MEDIA_HTTP_NODE: process.execPath,
    NODE_OPTIONS: `--import=${fixture}`,
    WX_APPID: appId,
    WX_CALLBACK_TOKEN: token,
    WX_CALLBACK_AES_KEY: encodingAESKey,
    CLOUDBASE_ENV: 'fixture-env',
    CLOUDBASE_APIKEY: 'ambient-api-key',
    MEDIA_HTTP_SECRET_ID: 'fixture-secret-id',
    MEDIA_HTTP_SECRET_KEY: 'fixture-secret-key',
  }

  const unconfigured = spawn(bootstrap, { env: { ...environment, MEDIA_HTTP_SECRET_KEY: '' } })
  let failureOutput = ''
  unconfigured.stderr.on('data', (chunk) => {
    failureOutput += chunk
  })
  const [failureCode] = await once(unconfigured, 'close')
  assert.equal(failureCode, 1)
  assert.equal(failureOutput, '媒体审核回调服务启动失败，请检查部署配置和监听端口\n')

  const child = spawn(bootstrap, { env: environment, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  const closed = once(child, 'close')
  t.after(async () => {
    child.kill()
    await closed
  })
  let output = ''
  assert.ok(child.stdout)
  assert.ok(child.stderr)
  child.stdout.on('data', (chunk) => {
    output += chunk
  })
  child.stderr.on('data', (chunk) => {
    output += chunk
  })

  const challenge = `/wechat/message?${new URLSearchParams({ signature: sign(), timestamp, nonce, echostr: 'a+b &' })}`
  let response: Response | undefined
  for (let attempt = 0; attempt < 50; attempt++) {
    response = await fetch(origin + challenge, { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
    if (response || child.exitCode !== null) {
      break
    }
    await setTimeout(30)
  }
  assert.equal(response?.status, 200, output)
  assert.equal(await response.text(), 'a+b &')
  assert.equal(await (await fetch(`${origin}/unknown`)).text(), 'not found')

  async function inspect(mode?: string) {
    const message = once(child, 'message', { signal: AbortSignal.timeout(2000) })
    child.send({ mode })
    const [state] = await message
    return state
  }

  async function post(ciphertext: string, signature?: string) {
    const response = await fetch(origin + postPath(ciphertext, signature), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Encrypt: ciphertext }),
      signal: AbortSignal.timeout(5000),
    })
    return { status: response.status, text: await response.text() }
  }

  const id = mediaReviewInboxId(appId, traceId)
  const success = { status: 200, text: 'success' }
  const retry = { status: 503, text: 'retry later' }
  assert.deepEqual(await inspect('missingCollection'), { rows: [], requests: [] })
  assert.deepEqual(await post(fixedMediaCiphertext, '0'.repeat(40)), { status: 401, text: 'invalid request' })
  assert.deepEqual(await post(fixedMediaCiphertext, fixedMediaSignature), retry)
  const missing = await inspect('rejectCommit')
  assert.deepEqual(missing.rows, [])
  assert.deepEqual(missing.requests.map((request: string) => request.split(' ')[0]), ['POST', 'GET', 'POST'])
  assert.match(missing.requests.at(-1), /\/rollback$/)

  assert.deepEqual(await post(fixedMediaCiphertext, fixedMediaSignature), retry)
  const rejected = await inspect('normal')
  assert.deepEqual(rejected.rows, [])
  assert.match(rejected.requests.at(-2), /\/commit$/)
  assert.match(rejected.requests.at(-1), /\/rollback$/)

  assert.deepEqual(await post(fixedMediaCiphertext, fixedMediaSignature), success)
  const first = await inspect()
  assert.equal(first.rows.length, 1)
  const [entry] = first.rows
  assert.deepEqual(entry, {
    _id: id,
    appId,
    traceId,
    result: { version: 2, errorCode: 0, suggest: 'pass' },
    state: 'pending',
    receivedAtMs: entry.receivedAtMs,
    nextRunAtMs: entry.receivedAtMs,
    purgeAtMs: entry.receivedAtMs + 172_800_000,
  })
  assert.ok(Number.isSafeInteger(entry.receivedAtMs))

  assert.deepEqual(await post(fixedMediaCiphertext, fixedMediaSignature), success)
  const repeated = await inspect('rejectCommit')
  assert.deepEqual(repeated.rows, first.rows)
  assert.deepEqual(repeated.requests.map((request: string) => request.split(' ')[0]), ['POST', 'GET', 'POST'])

  const risky = encrypt(mediaEvent({ result: { suggest: 'risky' } }))
  assert.deepEqual(await post(risky), retry)
  const rolledBack = await inspect('loseCommitResponse')
  assert.deepEqual(rolledBack.rows, first.rows)
  assert.match(rolledBack.requests.at(-2), /\/commit$/)
  assert.match(rolledBack.requests.at(-1), /\/rollback$/)

  assert.deepEqual(await post(risky), retry)
  const committed = await inspect('normal')
  const [conflict] = committed.rows
  assert.ok(conflict?.conflict, JSON.stringify(committed))
  assert.deepEqual(conflict, {
    ...entry,
    state: 'conflict',
    conflict: { result: { version: 2, errorCode: 0, suggest: 'risky' }, receivedAtMs: conflict.conflict.receivedAtMs },
  })
  assert.ok(conflict.conflict.receivedAtMs >= entry.receivedAtMs)
  assert.deepEqual(await post(risky), success)
  assert.deepEqual(await post(encrypt(mediaEvent({ result: { suggest: 'review' } }))), success)
  assert.deepEqual((await inspect()).rows, committed.rows)

  const concurrentTrace = 'concurrent-trace'
  const concurrent = encrypt(mediaEvent({ trace_id: concurrentTrace }))
  const deliveries = await Promise.all([post(concurrent), post(concurrent)])
  assert.ok(deliveries.some(delivery => delivery.status === 200))
  assert.ok(deliveries.every(delivery => delivery.status === 200 || delivery.status === 503))
  assert.deepEqual(await post(concurrent), success)
  const afterConcurrent = await inspect()
  assert.deepEqual(afterConcurrent.rows.map((row: { _id: string }) => row._id), [id, mediaReviewInboxId(appId, concurrentTrace)])
  assert.equal(output, '')
})
