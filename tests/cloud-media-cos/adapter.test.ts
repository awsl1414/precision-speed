import type { CosOptions } from '../../server/adapters/cloudbase/media-cos/index.ts'
import type { UploadPolicyInput } from '../../server/modules/community-media/ports.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 与媒体业务契约一起在部署版本的 Node 上运行。
import { test as it } from 'node:test'
import { createCosImageReader, createCosMaintenanceStorage, createCosReviewReader, createCosUploadStorage } from '../../server/adapters/cloudbase/media-cos/index.ts'

const now = 1_790_000_000_123
const bucket = 'media-example-1250000000'
const region = 'ap-shanghai'
const origin = `https://${bucket}.cos.${region}.myqcloud.com`
const role = {
  secretId: 'temporary-id',
  secretKey: 'synthetic-signing-key',
  sessionToken: 'synthetic+session/token==',
  expiresAtMs: now + 60 * 60_000,
}
const staging = 'community-media/staging/input_1'
const sealed = 'community-media/sealed/attempt-1'
const full = 'community-media/derived/attempt-1/full'
const thumb = 'community-media/derived/attempt-1/thumb'
const etag = '"example-etag"'
const policy: UploadPolicyInput = {
  bucket,
  expiresAtMs: now + 300_000,
  contentLengthRange: [1, 20_000_000],
  fixedFields: { 'key': staging, 'Content-Type': 'image/webp', 'success_action_status': '204' },
}
const copy = { sourceKey: staging, destinationKey: sealed, sourceETag: etag, writeUntilMs: now + 4000 }

function options(send?: typeof fetch): CosOptions {
  return {
    bucket,
    region,
    now: () => now,
    credentials: () => role,
    fetch: send ?? (() => assert.fail('请求应在发送前被拒绝')),
  }
}

function hmac(key: string, text: string) {
  return createHmac('sha1', key).update(text).digest('hex')
}

function sha1(text: string) {
  return createHash('sha1').update(text).digest('hex')
}

function encode(text: string) {
  return encodeURIComponent(text).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function verifySignature(url: URL, method: string, headers: Headers, auth: URLSearchParams, credentials = role) {
  assert.equal(url.origin, origin)
  assert.equal(auth.get('q-ak'), credentials.secretId)
  assert.equal(auth.get('q-sign-algorithm'), 'sha1')
  const time = auth.get('q-key-time') ?? ''
  assert.equal(auth.get('q-sign-time'), time)
  const query = auth.get('q-url-param-list') ?? ''
  const signedHeaders = auth.get('q-header-list') ?? ''
  const serialize = (keys: string, value: (key: string) => string | null) => keys
    ? keys.split(';').map(key => `${key}=${encode(value(key) ?? assert.fail(`缺少签名字段 ${key}`))}`).join('&')
    : ''
  const request = [
    method.toLowerCase(),
    decodeURIComponent(url.pathname),
    serialize(query, key => url.searchParams.get(key)),
    serialize(signedHeaders, key => key === 'host' ? url.host : headers.get(key)),
    '',
  ].join('\n')
  assert.equal(auth.get('q-signature'), hmac(hmac(credentials.secretKey, time), `sha1\n${time}\n${sha1(request)}\n`))
  assert.ok(signedHeaders.split(';').includes('host'))
  return auth
}

function verifyRequest(input: URL | Request | string, init?: RequestInit, credentials = role) {
  const headers = new Headers(init?.headers)
  const url = new URL(input.toString())
  assert.equal(init?.redirect, 'error')
  assert.ok(init.signal instanceof AbortSignal)
  assert.equal(headers.get('x-cos-security-token'), credentials.sessionToken || null)
  const auth = verifySignature(url, init.method ?? 'GET', headers, new URLSearchParams(headers.get('authorization') ?? ''), credentials)
  return { url, headers, auth }
}

function xmlError(code: string, status: number) {
  return new Response(`<Error><Code>${code}</Code><Message>opaque</Message></Error>`, { status })
}

it('POST policy 固定私有 staging 上传条件且只使用临时凭证签名', async () => {
  const storage = createCosUploadStorage(options())
  const { uploadUrl, formFields } = await storage.signPost(policy)
  assert.equal(uploadUrl, `${origin}/`)
  const text = Buffer.from(formFields.policy, 'base64').toString()
  const decoded = JSON.parse(text)
  const time = '1790000000;1790000300'
  assert.deepEqual(decoded, {
    expiration: new Date(policy.expiresAtMs).toISOString(),
    conditions: [
      { bucket },
      { key: staging },
      { 'Content-Type': 'image/webp' },
      { success_action_status: '204' },
      { acl: 'default' },
      ['content-length-range', 1, 20_000_000],
      { 'q-sign-algorithm': 'sha1' },
      { 'q-ak': role.secretId },
      { 'q-sign-time': time },
    ],
  })
  assert.deepEqual(formFields, {
    ...policy.fixedFields,
    'acl': 'default',
    'policy': formFields.policy,
    'q-sign-algorithm': 'sha1',
    'q-ak': role.secretId,
    'q-key-time': time,
    'q-signature': hmac(hmac(role.secretKey, time), sha1(text)),
    'x-cos-security-token': role.sessionToken,
  })
  assert.ok(!JSON.stringify(formFields).includes(role.secretKey))

  for (const input of [
    { ...policy, bucket: 'other-1250000000' },
    { ...policy, expiresAtMs: now },
    { ...policy, expiresAtMs: policy.expiresAtMs + 1 },
    { ...policy, contentLengthRange: [0, 20_000_001] },
    { ...policy, fixedFields: { ...policy.fixedFields, 'Content-Type': 'image/gif' } },
    { ...policy, fixedFields: { ...policy.fixedFields, key: sealed } },
  ]) {
    await assert.rejects(storage.signPost(input as UploadPolicyInput), { code: 'UNAVAILABLE' })
  }
  for (const credentials of [
    { ...role, sessionToken: undefined },
    { ...role, expiresAtMs: policy.expiresAtMs - 1 },
  ]) {
    const invalid = createCosUploadStorage({ ...options(), credentials: () => credentials })
    await assert.rejects(invalid.signPost(policy), { code: 'UNAVAILABLE' })
  }
})

it('HEAD 保留原始强 ETag 和字节数并区分缺失与 COS 错误', async () => {
  let reply = new Response(null, { headers: { etag, 'content-length': '1234' } })
  const storage = createCosUploadStorage(options(async (input, init) => {
    assert.equal(init?.method, 'HEAD')
    assert.equal(verifyRequest(input, init).url.pathname, `/${staging}`)
    return reply
  }))
  assert.deepEqual(await storage.head(staging), { etag, sizeBytes: 1234 })
  reply = new Response(null, { status: 404 })
  assert.equal(await storage.head(staging), null)
  for (const response of [
    new Response(null, { status: 403 }),
    new Response(null, { status: 404, headers: { 'x-cos-error-code': 'NoSuchBucket' } }),
    new Response(null, { headers: { 'etag': `W/${etag}`, 'content-length': '1234' } }),
    new Response(null, { headers: { etag, 'content-length': '1e3' } }),
    new Response(null, { headers: { etag, 'content-length': '1234', 'x-cos-version-id': 'versioned' } }),
  ]) {
    reply = response
    await assert.rejects(storage.head(staging), { code: 'UNAVAILABLE' })
  }
})

it('封存重放同时签入来源条件和禁止覆盖，源变更后仅认领已写入的同一次复制', async () => {
  let sourceETag = etag
  let destination: string | null = null
  let writes = 0
  let conflictStatus = 409
  const methods: string[] = []
  const send: typeof fetch = async (input, init) => {
    const { url, headers, auth } = verifyRequest(input, init)
    assert.equal(url.pathname, `/${sealed}`)
    assert.equal(auth.get('q-key-time'), '1790000000;1790000004')
    methods.push(init?.method ?? '')
    if (init?.method === 'HEAD') {
      return destination
        ? new Response(null, { headers: { etag, 'content-length': '12', 'x-cos-meta-seal-source': destination } })
        : new Response(null, { status: 404 })
    }
    const signedHeaders = auth.get('q-header-list')?.split(';')
    for (const [header, value] of Object.entries({
      'x-cos-copy-source': `${new URL(origin).host}/${staging}`,
      'x-cos-copy-source-if-match': etag,
      'x-cos-forbid-overwrite': 'true',
      'x-cos-metadata-directive': 'Replaced',
    })) {
      assert.equal(headers.get(header), value)
      assert.ok(signedHeaders?.includes(header))
    }
    if (headers.get('x-cos-copy-source-if-match') !== sourceETag) {
      return xmlError('PreconditionFailed', 412)
    }
    if (destination) {
      return xmlError('FileAlreadyExists', conflictStatus)
    }
    destination = headers.get('x-cos-meta-seal-source')
    assert.ok(destination)
    assert.ok(signedHeaders?.includes('x-cos-meta-seal-source'))
    writes++
    sourceETag = '"new-upload"'
    throw new Error('COS 写入之后连接中断')
  }
  const storage = createCosUploadStorage(options(send))
  assert.equal(await storage.copyIfMatch(copy), 'copied')
  assert.deepEqual(methods, ['PUT', 'PUT', 'HEAD'])
  sourceETag = etag
  conflictStatus = 200
  assert.equal(await storage.copyIfMatch(copy), 'copied')
  destination = '另一笔封存'
  await assert.rejects(storage.copyIfMatch(copy), { code: 'UNAVAILABLE' })
  destination = null
  sourceETag = '"new-upload"'
  assert.equal(await storage.copyIfMatch(copy), 'source-changed')
  assert.equal(writes, 1)
})

it('封存成功需 COS 复制回执，失效或超时的重放不能发起写入', async () => {
  let time = now
  let calls = 0
  let reply: Response | null = new Response(`<CopyObjectResult><ETag>${etag}</ETag></CopyObjectResult>`)
  const storage = createCosUploadStorage({
    ...options(async () => {
      calls++
      if (!reply) {
        time = copy.writeUntilMs
        throw new Error('连接中断')
      }
      return reply
    }),
    now: () => time,
  })
  assert.equal(await storage.copyIfMatch(copy), 'copied')
  reply = xmlError('AccessDenied', 200)
  await assert.rejects(storage.copyIfMatch(copy), { code: 'UNAVAILABLE' })
  reply = new Response(`<CopyObjectResult><ETag>${etag}</ETag></CopyObjectResult>`, { headers: { 'x-cos-version-id': 'versioned' } })
  await assert.rejects(storage.copyIfMatch(copy), { code: 'UNAVAILABLE' })
  reply = null
  await assert.rejects(storage.copyIfMatch(copy), { code: 'UNAVAILABLE' })
  await assert.rejects(storage.copyIfMatch(copy), { code: 'UNAVAILABLE' })
  assert.equal(calls, 4)
})

it('维护删除只接受媒体键和有效租约，对象已不存在时可重入', async () => {
  let calls = 0
  const maintenance = createCosMaintenanceStorage(options(async (input, init) => {
    assert.equal(init?.method, 'DELETE')
    const { url, auth } = verifyRequest(input, init)
    assert.equal(url.pathname, `/${thumb}`)
    assert.equal(auth.get('q-key-time'), '1790000000;1790000003')
    calls++
    if (calls === 1) {
      return new Response(null, { status: 204 })
    }
    if (calls === 4) {
      return new Response(null, { status: 204, headers: { 'x-cos-delete-marker': 'true' } })
    }
    return xmlError(calls === 2 ? 'NoSuchKey' : 'NoSuchBucket', 404)
  }))
  await maintenance.deleteObject({ key: thumb, leaseUntilMs: now + 3000 })
  await maintenance.deleteObject({ key: thumb, leaseUntilMs: now + 3000 })
  await assert.rejects(maintenance.deleteObject({ key: thumb, leaseUntilMs: now + 3000 }), { code: 'UNAVAILABLE' })
  await assert.rejects(maintenance.deleteObject({ key: thumb, leaseUntilMs: now + 3000 }), { code: 'UNAVAILABLE' })
  await assert.rejects(maintenance.deleteObject({ key: thumb, leaseUntilMs: now }), { code: 'UNAVAILABLE' })
  await assert.rejects(maintenance.deleteObject({ key: 'community-media/staging/%2e%2e', leaseUntilMs: now + 3000 }), { code: 'UNAVAILABLE' })
  assert.equal(calls, 4)
})

it('巡检按前缀分页，URL 编解码保留 COS 游标且跳过非业务对象键', async () => {
  const prefix = 'community-media/staging/'
  const marker = `${prefix}旧 文件%2F+副本`
  let calls = 0
  const maintenance = createCosMaintenanceStorage(options(async (input, init) => {
    const { url, auth } = verifyRequest(input, init)
    assert.equal(url.pathname, '/')
    assert.equal(url.searchParams.get('prefix'), prefix)
    assert.equal(url.searchParams.get('max-keys'), '2')
    assert.equal(url.searchParams.get('encoding-type'), 'url')
    assert.ok(auth.get('q-url-param-list')?.split(';').includes('prefix'))
    const actualMarker = url.searchParams.get('marker')
    const header = `<ListBucketResult><Name>${bucket}</Name><EncodingType>url</EncodingType>`
    calls++
    if (calls === 1) {
      assert.equal(actualMarker, null)
      return new Response(`${header}<IsTruncated>true</IsTruncated><NextMarker>${encode(marker)}</NextMarker><Contents><Key>${encode(staging)}</Key></Contents><Contents><Key>${encode(marker)}</Key></Contents></ListBucketResult>`)
    }
    assert.equal(actualMarker, marker)
    assert.ok(url.search.includes('%20'))
    return new Response(`${header}<IsTruncated>false</IsTruncated></ListBucketResult>`)
  }))
  assert.deepEqual(await maintenance.listObjects({ kind: 'staging', limit: 2 }), { keys: [staging], nextMarker: marker })
  assert.deepEqual(await maintenance.listObjects({ kind: 'staging', limit: 2, marker }), { keys: [], nextMarker: null })
  await assert.rejects(maintenance.listObjects({ kind: 'staging', limit: 51 }), { code: 'UNAVAILABLE' })
  await assert.rejects(maintenance.listObjects({ kind: 'staging', limit: 2, marker: sealed }), { code: 'UNAVAILABLE' })
  assert.equal(calls, 2)
})

it('HTTP 只读经授权的净化对象，核对类型和实际传输字节数', async () => {
  const http = { secretId: 'http-only', secretKey: 'http-only-key', sessionToken: '', expiresAtMs: now + 60_000 }
  const headers = { 'content-type': 'image/png', 'content-length': '3' }
  let response = new Response('abc', { headers })
  let calls = 0
  const reader = createCosImageReader({
    ...options(async (input, init) => {
      calls++
      assert.equal(init?.method, 'GET')
      assert.equal(verifyRequest(input, init, http).url.pathname, `/${thumb}`)
      return response
    }),
    credentials: () => ({ secretId: http.secretId, secretKey: http.secretKey }),
  })
  const authorized = { status: 200, objectKey: thumb, mime: 'image/png', sizeBytes: 3 } as const
  assert.deepEqual(await reader.readSanitizedImage(authorized), Buffer.from('abc'))
  for (const invalid of [
    new Response('abc', { headers: { ...headers, 'content-type': 'text/html' } }),
    new Response('abcd', { headers }),
    new Response('ab', { headers }),
    new Response('abc', { headers: { ...headers, 'content-encoding': 'gzip' } }),
    xmlError('NoSuchKey', 404),
  ]) {
    response = invalid
    await assert.rejects(reader.readSanitizedImage(authorized), { code: 'UNAVAILABLE' })
  }
  await assert.rejects(reader.readSanitizedImage({ ...authorized, objectKey: sealed }), { code: 'UNAVAILABLE' })
  await assert.rejects(reader.readSanitizedImage({ ...authorized, sizeBytes: 5 * 1024 * 1024 + 1 }), { code: 'UNAVAILABLE' })
  assert.equal(calls, 6)
  assert.deepEqual(Object.keys(reader), ['readSanitizedImage'])
})

it('审核专用 URL 将临时凭证绑定到 HTTPS GET 和指定大图，有效期 40 分钟', async () => {
  const review = createCosReviewReader(options())
  const url = new URL(await review.signReviewGet(full))
  assert.equal(url.pathname, `/${full}`)
  const auth = verifySignature(url, 'GET', new Headers(), url.searchParams)
  assert.equal(auth.get('q-key-time'), '1790000000;1790002400')
  assert.equal(auth.get('x-cos-security-token'), role.sessionToken)
  assert.ok(!url.href.includes(role.secretKey))
  await assert.rejects(review.signReviewGet(thumb), { code: 'UNAVAILABLE' })
  await assert.rejects(review.signReviewGet(staging), { code: 'UNAVAILABLE' })
  const short = createCosReviewReader({ ...options(), credentials: () => ({ ...role, expiresAtMs: now + 35 * 60_000 }) })
  await assert.rejects(short.signReviewGet(full), { code: 'UNAVAILABLE' })
  assert.deepEqual(Object.keys(review), ['signReviewGet'])
})

it('配置只接受标准桶名和地域，隔离写入与维护方法', () => {
  for (const input of [
    { ...options(), bucket: 'my-bucket' },
    { ...options(), bucket: 'media-1250000000.evil.invalid' },
    { ...options(), region: 'ap-shanghai/evil' },
  ]) {
    assert.throws(() => createCosUploadStorage(input), TypeError)
  }
  assert.deepEqual(Object.keys(createCosUploadStorage(options())), ['signPost', 'head', 'copyIfMatch'])
  assert.deepEqual(Object.keys(createCosMaintenanceStorage(options())), ['deleteObject', 'listObjects'])
})
