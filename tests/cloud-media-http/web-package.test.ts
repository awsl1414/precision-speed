import type { ChildProcess } from 'node:child_process'
import type { OutgoingHttpHeaders } from 'node:http'
import type { CosMode, ImageDocuments } from './image-fixture.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 部署包验证通过 Node 自带的测试运行器启动独立进程。
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { mediaReviewInboxId } from '../../server/adapters/cloudbase/media-http/index.ts'
import { appId, encodingAESKey, encrypt, fixedMediaCiphertext, fixedMediaSignature, mediaEvent, nonce, postPath, sign, timestamp, token, traceId } from './fixture.ts'
import { cosObjectPath, environmentId, imageBytes, imageDigest, imageDocuments, imageId, imagePath, imageToken, postId, reportId, sessionId } from './image-fixture.ts'

const archive = process.env.MEDIA_HTTP_TEST_ARCHIVE
const origin = 'http://127.0.0.1:9000'
const challenge = `/wechat/message?${new URLSearchParams({ signature: sign(), timestamp, nonce, echostr: 'a+b &' })}`

async function waitForChallenge(child: ChildProcess) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const response = await fetch(origin + challenge, { signal: AbortSignal.timeout(1000) }).catch(() => undefined)
    if (response || child.exitCode !== null) {
      return response
    }
    await setTimeout(30)
  }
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

interface ImageTransportState {
  requests: string[]
  cosRequests: string[]
  openTransactions: number
}

function assertImageTransaction(state: ImageTransportState, documents: string[], cosRequests: string[]) {
  const [start, ...rest] = state.requests
  const finish = rest.pop()
  assert.match(start, /^POST .*\/transactions$/)
  assert.match(finish ?? '', /^POST .*\/transactions\/test-\d+\/commit$/)
  assert.deepEqual(rest, documents.map((document) => {
    const [collection, id] = document.split('/')
    return `GET /v1/database/instances/(default)/databases/(default)/collections/${collection}/documents/${id}`
  }))
  assert.equal(state.openTransactions, 0)
  assert.deepEqual(state.cosRequests, cosRequests)
}

interface ImageRequest {
  method?: string
  path?: string
  headers?: OutgoingHttpHeaders | readonly string[]
}

async function readImage({ method = 'GET', path = `${imagePath}/full`, headers = { authorization: `Bearer ${imageToken}` } }: ImageRequest = {}) {
  const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: 9000, method, path, headers, agent: false, signal: AbortSignal.timeout(10000) }, resolve)
    req.on('error', reject)
    req.end()
  })
  const body = Buffer.concat(await response.toArray())
  assert.equal(response.headers['cache-control'], 'private, no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.headers.location, undefined)
  assert.equal(response.headers.authorization, undefined)
  return { status: response.statusCode, headers: response.headers, body }
}

async function expectImageError(status: 404 | 503, options?: ImageRequest) {
  const response = await readImage(options)
  assert.equal(response.status, status)
  assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(response.body.toString(), options?.method === 'HEAD' ? '' : status === 404 ? 'not found' : 'retry later')
}

test('SCF ZIP 通过 bootstrap 启动并使用真实锁定 SDK 收件和读图', { skip: !archive, timeout: 30000 }, async (t) => {
  assert.equal(process.version, 'v24.11.1')
  assert.ok(archive)
  const directory = mkdtempSync(join(tmpdir(), 'precision-media-http-web-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  execFileSync('unzip', ['-q', resolve(archive), '-d', directory])
  const bootstrap = join(directory, 'scf_bootstrap')
  assert.equal(statSync(bootstrap).mode & 0o777, 0o755)
  for (const [name, version] of [['@cloudbase/node-sdk', '4.2.1'], ['@cloudbase/js-sdk', '3.10.4'], ['cos-nodejs-sdk-v5', '3.0.0']]) {
    const manifest = JSON.parse(readFileSync(join(directory, 'node_modules', name, 'package.json'), 'utf8'))
    assert.equal(manifest.version, version)
  }
  const fixture = new URL('./cloudbase-transport-fixture.ts', import.meta.url).href
  const environment = {
    PATH: process.env.PATH,
    PRECISION_MEDIA_HTTP_NODE: process.execPath,
    NODE_OPTIONS: `--import=${fixture}`,
    WX_APPID: appId,
    WX_CALLBACK_TOKEN: token,
    WX_CALLBACK_AES_KEY: encodingAESKey,
    CLOUDBASE_ENV: environmentId,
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

  await t.test('可用现有回调配置单独收件，图片配置缺失时返回 503', async () => {
    const callbackOnly = spawn(bootstrap, { env: environment })
    const closed = once(callbackOnly, 'close')
    try {
      const response = await waitForChallenge(callbackOnly)
      assert.equal(response?.status, 200)
      assert.equal(await response.text(), 'a+b &')
      assert.deepEqual(await post(fixedMediaCiphertext, fixedMediaSignature), { status: 200, text: 'success' })
      await expectImageError(503)
    }
    finally {
      callbackOnly.kill()
      await closed
    }
  })

  const child = spawn(bootstrap, {
    env: { ...environment, COS_BUCKET: 'images-123456', COS_REGION: 'ap-shanghai', MEDIA_ORIGIN: 'https://images.example.invalid' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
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

  const response = await waitForChallenge(child)
  assert.equal(response?.status, 200, output)
  assert.equal(await response.text(), 'a+b &')
  assert.equal(await (await fetch(`${origin}/unknown`)).text(), 'not found')

  async function inspect(mode?: string, options?: { images?: ImageDocuments, cosMode?: CosMode, inspectImages: true }) {
    const message = once(child, 'message', { signal: AbortSignal.timeout(2000) })
    child.send({ mode, ...options })
    const [state] = await message
    return state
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

  async function inspectImage(images?: ImageDocuments, mode = 'normal', cosMode: CosMode = 'normal') {
    const { requests, cosRequests, openTransactions } = await inspect(mode, { images, cosMode, inspectImages: true })
    return { requests, cosRequests, openTransactions } as ImageTransportState
  }

  async function expectDenied(images: ImageDocuments, options?: ImageRequest) {
    await inspectImage(images)
    await expectImageError(404, options)
    const result = await inspectImage()
    assert.match(result.requests[0] ?? '', /^POST .*\/transactions$/)
    assert.match(result.requests.at(-1) ?? '', /\/(commit|rollback)$/)
    assert.equal(result.openTransactions, 0)
    assert.deepEqual(result.cosRequests, [])
  }

  await t.test('严格拒绝非固定路径、方法和凭证形态，且不会查询 SDK', async () => {
    for (const path of [
      `/v1/community/image/full/${imageId}`,
      `${imagePath}/full?token=${imageToken}`,
      `${imagePath}/full#fragment`,
      `${imagePath}/full/`,
      '/v1/community/image//full',
      '/v1/community/image/%69mage-private/full',
      '/v1/community/image/image%2Fprivate/full',
      '/v1/community/image/image%252Fprivate/full',
      '/v1/community/image/../full',
      '/v1/community/image/./image-private/full',
      '/v1/community/image/image\\private/full',
      `/v1/community/image/${'x'.repeat(129)}/full`,
      `${imagePath}/original`,
      `https://untrusted.invalid${imagePath}/full`,
      `//untrusted.invalid${imagePath}/full`,
    ]) {
      await expectImageError(404, { path })
    }
    for (const method of ['POST', 'HEAD', 'OPTIONS']) {
      await expectImageError(404, { method })
    }
    for (const authorization of [undefined, imageToken, `Basic ${imageToken}`, 'Bearer short', `Bearer  ${imageToken}`, `Bearer ${imageToken}=`, `Bearer ${imageToken}, Bearer ${imageToken}`]) {
      await expectImageError(404, { headers: authorization ? { authorization } : {} })
    }
    await expectImageError(404, { headers: ['Host', '127.0.0.1:9000', 'Authorization', `Bearer ${imageToken}`, 'Authorization', `Bearer ${imageToken}`] })
    assert.deepEqual(await inspectImage(), { requests: [], cosRequests: [], openTransactions: 0 })
  })

  await t.test('COS 只读取通过事务授权的净化大图和缩略图，按受控头返回', async () => {
    for (const variant of ['full', 'thumb'] as const) {
      await inspectImage(imageDocuments({ variant }))
      const response = await readImage({ path: `${imagePath}/${variant}`, headers: { authorization: `bEaReR ${imageToken}` } })
      assert.equal(response.status, 200)
      assert.equal(response.headers['content-type'], variant === 'full' ? 'image/jpeg' : 'image/png')
      assert.equal(response.headers['content-length'], String(imageBytes[variant].length))
      assert.equal(response.headers['set-cookie'], undefined)
      assert.deepEqual(response.body, imageBytes[variant])
      assertImageTransaction(await inspectImage(), [`image_grants/${imageDigest}`, `posts/${postId}`, `media_assets/${imageId}`, `media_objects/${imageDocuments().media_objects[variant === 'full' ? 0 : 1]._id}`], [`${cosObjectPath}/${variant}`])
    }
  })

  await t.test('检查当前会话、本人及举报范围，角色撤回和过期即时生效', async () => {
    const mine = imageDocuments({ view: 'mine' })
    await inspectImage(mine)
    assert.equal((await readImage()).status, 200)
    assert.ok((await inspectImage()).requests.some(request => request.endsWith(`/sessions/documents/${sessionId}`)))

    await expectDenied({ ...mine, sessions: [{ ...mine.sessions[0], userId: 'owner-b' }] })
    await expectDenied({ ...mine, posts: [{ ...mine.posts[0], ownerId: 'owner-b' }] })
    await expectDenied({ ...mine, sessions: [{ ...mine.sessions[0], environmentId: 'other-env' }] })
    await expectDenied({ ...mine, sessions: [{ ...mine.sessions[0], revokedAtMs: Date.now() }] })
    await expectDenied({ ...mine, sessions: [{ ...mine.sessions[0], expiresAtMs: Date.now() }] })

    const report = imageDocuments({ view: 'report' })
    await inspectImage(report)
    assert.equal((await readImage()).status, 200)
    assertImageTransaction(await inspectImage(), [
      `image_grants/${imageDigest}`,
      `posts/${postId}`,
      `sessions/${sessionId}`,
      `maintainers/${report.sessions[0].userId}`,
      `reports/${reportId}`,
      `report_cases/${report.report_cases[0]._id}`,
      `posts/${postId}`,
      `media_assets/${imageId}`,
      `media_objects/${report.media_objects[0]._id}`,
    ], [`${cosObjectPath}/full`])
    await expectDenied({ ...report, maintainers: [{ ...report.maintainers[0], enabled: false }] })
    await expectDenied({ ...report, reports: [{ ...report.reports[0], targetId: 'other-post' }] })
    await expectDenied({ ...report, report_cases: [] })
    await expectDenied({ ...report, report_cases: [{ ...report.report_cases[0], state: 'processed', outcome: 'takenDown', processedAtMs: 0, purgeAtMs: Date.now() }] })
    await expectDenied({ ...report, posts: [{ ...report.posts[0], revision: 2, state: 'takenDown' }] })
  })

  await t.test('过期、撤销、缺失文档和不匹配的图片都返回相同的 404', async () => {
    const published = imageDocuments()
    await expectDenied({ ...published, image_grants: [{ ...published.image_grants[0], expiresAtMs: Date.now() }] })
    await expectDenied({ ...published, image_grants: [] })
    await expectDenied({ ...published, posts: [{ ...published.posts[0], state: 'deleted' }] })
    await expectDenied({ ...published, posts: [{ ...published.posts[0], state: 'takenDown' }] })
    await expectDenied({ ...published, posts: [{ ...published.posts[0], revision: 2 }] })
    await expectDenied({ ...published, media_assets: [{ ...published.media_assets[0], binding: { postId, revision: 2 } }] })
    await expectDenied({ ...published, media_objects: [{ ...published.media_objects[0], deleted: true }] })
    await expectDenied(published, { path: `${imagePath}/thumb` })
    await expectDenied(published, { path: '/v1/community/image/other-image/full' })
  })

  await t.test('拒绝未确认的事务和 COS 错误，响应无上游信息或重定向', async () => {
    const published = imageDocuments()
    await inspectImage(published, 'rejectCommit')
    await expectImageError(503)
    const rolledBack = await inspectImage(published)
    assert.match(rolledBack.requests.at(-2) ?? '', /\/commit$/)
    assert.match(rolledBack.requests.at(-1) ?? '', /\/rollback$/)
    assert.equal(rolledBack.requests.length, 7)
    assert.equal(rolledBack.openTransactions, 0)
    assert.deepEqual(rolledBack.cosRequests, [])

    await inspectImage({}, 'normal')
    await expectImageError(503)
    const missing = await inspectImage(published)
    assert.match(missing.requests.at(-1) ?? '', /\/rollback$/)
    assert.equal(missing.openTransactions, 0)
    assert.deepEqual(missing.cosRequests, [])

    for (const mode of ['badMime', 'declaredOversize', 'streamOversize', 'short', 'fault', 'missingObject', 'redirect', 'encoded'] as const) {
      await inspectImage(published, 'normal', mode)
      await expectImageError(503)
      assert.deepEqual((await inspectImage()).cosRequests, [`${cosObjectPath}/full`])
    }
  })

  assert.equal(output, '')
})
