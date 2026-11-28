import type { CosDerivationStorage, CosOptions } from '../../server/adapters/cloudbase/media-cos/index.ts'
import type { UploadPolicyInput } from '../../server/modules/community-media/ports.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
// eslint-disable-next-line test/no-import-node-test -- 与媒体业务契约一起在部署版本的 Node 上运行。
import { test as it } from 'node:test'
import { createCosDerivationStorage, createCosImageReader, createCosMaintenanceStorage, createCosReviewReader, createCosUploadStorage } from '../../server/adapters/cloudbase/media-cos/index.ts'
import { mediaLimits } from '../../server/modules/community-media/index.ts'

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

const lease = {
  attemptId: 'attempt-1',
  writeUntilMs: now + 4000,
  sealed: { key: sealed, etag, sizeBytes: 3 },
  keys: { full, thumb },
} as const

function derivative(text: string, mime: 'image/jpeg' | 'image/png' = 'image/png') {
  const bytes = Buffer.from(text)
  return { bytes, metadata: { mime, sizeBytes: bytes.length, contentDigest: createHash('sha256').update(bytes).digest('hex') } }
}

const variants = { full: derivative('sanitized-full'), thumb: derivative('sanitized-thumb', 'image/jpeg') }
const metadata = { full: variants.full.metadata, thumb: variants.thumb.metadata }
const unavailable = { code: 'UNAVAILABLE' }

it('派生入口拒绝无临时凭据、越权键、弱 ETag 和无效租约', async () => {
  let requests = 0
  const settings = options(async () => {
    requests++
    return new Response(null, { status: 500 })
  })
  const storage = createCosDerivationStorage(settings)
  for (const invalid of [
    { ...lease, sealed: { ...lease.sealed, key: staging } },
    { ...lease, sealed: { ...lease.sealed, key: 'community-media/sealed/%2e%2e' } },
    { ...lease, sealed: { ...lease.sealed, etag: `W/${etag}` } },
    { ...lease, sealed: { ...lease.sealed, etag: '*' } },
    { ...lease, sealed: { ...lease.sealed, sizeBytes: mediaLimits.maxUploadBytes + 1 } },
    { ...lease, sealed: { ...lease.sealed, sizeBytes: 0 } },
    { ...lease, attemptId: 'unregistered' },
    { ...lease, keys: { full: thumb, thumb: full } },
    { ...lease, keys: { full, thumb: 'community-media/derived/other/thumb' } },
    { ...lease, writeUntilMs: now },
  ]) {
    const input = invalid as Parameters<CosDerivationStorage['readSealedImage']>[0]
    await assert.rejects(storage.readSealedImage(input), unavailable)
    await assert.rejects(storage.writeSanitizedImages(input, variants), unavailable)
  }
  for (const credentials of [
    () => { throw new Error('没有可用角色凭据') },
    () => ({ ...role, sessionToken: undefined }),
    () => ({ ...role, expiresAtMs: now }),
  ]) {
    const denied = createCosDerivationStorage({ ...settings, credentials })
    await assert.rejects(denied.readSealedImage(lease), unavailable)
    await assert.rejects(denied.writeSanitizedImages(lease, variants), unavailable)
  }
  assert.equal(requests, 0)
})

it('封存读签入强 ETag 和单一范围，接受覆盖整个对象的 200 或 206', async () => {
  for (const [sizeBytes, status] of [[1, 206], [3, 200], [mediaLimits.maxUploadBytes, 206]]) {
    const bytes = Buffer.alloc(sizeBytes, 0x42)
    const storage = createCosDerivationStorage(options(async (input, init) => {
      const { url, headers, auth } = verifyRequest(input, init)
      assert.equal(init?.method, 'GET')
      assert.equal(url.pathname, `/${sealed}`)
      assert.equal(url.search, '')
      assert.equal(headers.get('if-match'), etag)
      assert.equal(headers.get('range'), `bytes=0-${sizeBytes - 1}`)
      assert.equal(headers.get('accept-encoding'), 'identity')
      assert.deepEqual(auth.get('q-header-list')?.split(';'), ['host', 'if-match', 'range'])
      assert.equal(auth.get('q-key-time'), '1790000000;1790000004')
      return new Response(bytes, {
        status,
        headers: {
          'etag': etag,
          'content-length': String(sizeBytes),
          ...(status === 206 && { 'content-range': `bytes 0-${sizeBytes - 1}/${sizeBytes}` }),
        },
      })
    }))
    assert.deepEqual(await storage.readSealedImage({ ...lease, sealed: { ...lease.sealed, sizeBytes } }), bytes)
  }
})

it('封存读拒绝源变化、重定向、编码、异常范围和缺失或矛盾的长度', async () => {
  const headers = { 'etag': etag, 'content-length': '3' }
  const cases: [number, Record<string, string>][] = [
    [412, headers],
    [302, { ...headers, location: 'https://example.invalid/' }],
    [200, { ...headers, etag: '"changed"' }],
    [200, { 'content-length': '3' }],
    [200, { etag }],
    [200, { ...headers, 'content-length': '3, 3' }],
    [200, { ...headers, 'content-length': '4' }],
    [200, { ...headers, 'content-encoding': 'gzip' }],
    [200, { ...headers, 'transfer-encoding': 'chunked' }],
    [200, { ...headers, 'x-cos-version-id': 'unexpected' }],
    [200, { ...headers, 'content-range': 'bytes 0-2/3' }],
    [206, headers],
    [206, { ...headers, 'content-range': 'bytes 0-2/4' }],
    [206, { ...headers, 'content-range': 'bytes 1-3/4' }],
    [206, { ...headers, 'content-range': 'bytes 0-2/*' }],
  ]
  for (const [status, replyHeaders] of cases) {
    let cancelled = false
    const body = new ReadableStream({
      pull: () => assert.fail('不应读取头部不匹配的响应'),
      cancel: () => { cancelled = true },
    }, { highWaterMark: 0 })
    const storage = createCosDerivationStorage(options(async () => new Response(body, { status, headers: replyHeaders })))
    await assert.rejects(storage.readSealedImage(lease), unavailable)
    assert.ok(cancelled, `${status}: ${JSON.stringify(replyHeaders)}`)
  }
  const short = createCosDerivationStorage(options(async () => new Response('ab', { headers })))
  await assert.rejects(short.readSealedImage(lease), unavailable)
  let reads = 0
  let cancelled = false
  const oversized = new ReadableStream({
    pull: (controller) => {
      reads++
      controller.enqueue(Buffer.from('ab'))
    },
    cancel: () => { cancelled = true },
  }, { highWaterMark: 0 })
  const storage = createCosDerivationStorage(options(async () => new Response(oversized, { headers })))
  await assert.rejects(storage.readSealedImage(lease), unavailable)
  assert.equal(reads, 2)
  assert.ok(cancelled)
})

function derivationCos() {
  const objects = new Map<string, { headers: Headers, bytes: Buffer }>()
  const requests: string[] = []
  const writes: string[] = []
  function store(key: string, headers: Headers, bytes: Buffer) {
    const etag = `"cos-${key.split('/').at(-1)}"`
    const storedHeaders = new Headers({ etag })
    for (const header of ['content-type', 'content-length', 'x-cos-meta-content-sha256']) {
      storedHeaders.set(header, headers.get(header) ?? '')
    }
    objects.set(key, { headers: storedHeaders, bytes })
    return new Response(null, { headers: { etag, 'content-length': '0' } })
  }
  function storage(aroundPut?: (key: string, put: () => Response) => Response | Promise<Response>, clock = () => now): CosDerivationStorage {
    const send: typeof fetch = async (input, init) => {
      const { url, auth, headers } = verifyRequest(input, init)
      const key = url.pathname.slice(1)
      assert.ok(key === full || key === thumb)
      assert.equal(url.search, '')
      requests.push(`${init?.method} ${key}`)
      if (init?.method === 'HEAD') {
        const stored = objects.get(key)
        if (stored && headers.has('if-match')) {
          assert.ok(auth.get('q-header-list')?.split(';').includes('if-match'))
          if (headers.get('if-match') !== stored.headers.get('etag')) {
            return new Response(null, { status: 412 })
          }
        }
        return stored ? new Response(null, { headers: stored.headers }) : new Response(null, { status: 404 })
      }
      assert.equal(init?.method, 'PUT')
      assert.equal(auth.get('q-key-time'), '1790000000;1790000004')
      assert.ok(init.body instanceof Uint8Array)
      const bytes = Buffer.from(init.body)
      const expected = {
        'content-length': String(bytes.length),
        'content-type': key === full ? variants.full.metadata.mime : variants.thumb.metadata.mime,
        'content-md5': createHash('md5').update(bytes).digest('base64'),
        'x-cos-acl': 'private',
        'x-cos-forbid-overwrite': 'true',
        'x-cos-meta-content-sha256': createHash('sha256').update(bytes).digest('hex'),
      }
      for (const [name, value] of Object.entries(expected)) {
        assert.equal(headers.get(name), value)
        assert.ok(auth.get('q-header-list')?.split(';').includes(name))
      }
      const put = () => {
        if (objects.has(key)) {
          return xmlError('FileAlreadyExists', 409)
        }
        writes.push(key)
        return store(key, headers, bytes)
      }
      return aroundPut ? await aroundPut(key, put) : put()
    }
    return createCosDerivationStorage({ ...options(send), now: clock })
  }
  return { objects, requests, storage, writes }
}

it('派生写按角色签发私有单次 PUT，HEAD 核对后返回两份提交元信息', async () => {
  const cos = derivationCos()
  const storage = cos.storage()
  assert.deepEqual(await storage.writeSanitizedImages(lease, variants), metadata)
  assert.deepEqual(cos.objects.get(full)?.bytes, variants.full.bytes)
  assert.deepEqual(cos.objects.get(thumb)?.bytes, variants.thumb.bytes)
  assert.deepEqual(cos.requests, [`PUT ${full}`, `HEAD ${full}`, `PUT ${thumb}`, `HEAD ${thumb}`])
  assert.deepEqual(await storage.writeSanitizedImages(lease, variants), metadata)
  assert.deepEqual(cos.writes, [full, thumb])
  const exceeded = Buffer.alloc(mediaLimits.maxFullBytes + 1)
  for (const invalid of [
    { ...variants.thumb, bytes: exceeded, metadata: { ...metadata.thumb, sizeBytes: exceeded.length } },
    { ...variants.thumb, metadata: { ...metadata.thumb, sizeBytes: 3 } },
    { ...variants.thumb, metadata: { ...metadata.thumb, contentDigest: metadata.full.contentDigest } },
    { ...variants.thumb, metadata: { ...metadata.thumb, mime: 'image/webp' as 'image/png' } },
    derivative(''),
  ]) {
    await assert.rejects(storage.writeSanitizedImages(lease, { ...variants, thumb: invalid }), unavailable)
  }
  assert.equal(cos.requests.length, 8)
})

it('部分写入后，同租约并发重放和响应丢失只创建一份大图和缩略图', async () => {
  const cos = derivationCos()
  const partial = cos.storage((key, put) => key === full ? put() : new Response(null, { status: 503 }))
  await assert.rejects(partial.writeSanitizedImages(lease, variants), unavailable)
  assert.deepEqual(cos.writes, [full])
  assert.deepEqual(cos.requests, [`PUT ${full}`, `HEAD ${full}`, `PUT ${thumb}`, `HEAD ${thumb}`, `PUT ${thumb}`, `HEAD ${thumb}`])
  await assert.rejects(cos.storage().writeSanitizedImages(lease, { ...variants, full: derivative('different-full') }), unavailable)
  assert.deepEqual(cos.requests.slice(6), [`PUT ${full}`, `HEAD ${full}`])

  const competing = Promise.withResolvers<void>()
  const first = cos.storage(async (key, put) => {
    const response = put()
    if (key === thumb) {
      competing.resolve()
      throw new Error('COS 写入后连接中断')
    }
    return response
  })
  const second = cos.storage(async (key, put) => {
    if (key === thumb) {
      await competing.promise
    }
    return put()
  })
  assert.deepEqual(await Promise.all([
    first.writeSanitizedImages(lease, variants),
    second.writeSanitizedImages(lease, variants),
  ]), [metadata, metadata])
  assert.deepEqual(cos.writes, [full, thumb])
})

it('结果未知后先 HEAD，尚未出现时重试仍受 COS 原子禁止覆盖保护', async () => {
  const cos = derivationCos()
  let latePut: (() => Response) | undefined
  const storage = cos.storage((key, put) => {
    if (key === thumb) {
      return put()
    }
    if (!latePut) {
      latePut = put
      throw new Error('请求先超时，COS 随后才完成 PUT')
    }
    assert.equal(latePut().status, 200)
    return put()
  })
  assert.deepEqual(await storage.writeSanitizedImages(lease, variants), metadata)
  assert.deepEqual(cos.requests, [`PUT ${full}`, `HEAD ${full}`, `PUT ${full}`, `HEAD ${full}`, `PUT ${thumb}`, `HEAD ${thumb}`])
  assert.deepEqual(cos.writes, [full, thumb])
})

it('已占目标的摘要、大小、类型或实体标识冲突时不返回元信息', async () => {
  for (const [header, value] of [
    ['x-cos-meta-content-sha256', '0'.repeat(64)],
    ['content-length', '1'],
    ['content-type', 'image/jpeg'],
    ['etag', `W/${etag}`],
    ['x-cos-version-id', 'versioned'],
    ['content-encoding', 'gzip'],
  ]) {
    const cos = derivationCos()
    const first = cos.storage((key, put) => key === full ? put() : new Response(null, { status: 403 }))
    await assert.rejects(first.writeSanitizedImages(lease, variants), unavailable)
    const stored = cos.objects.get(full)
    assert.ok(stored)
    stored.headers.set(header, value)
    cos.requests.length = 0
    await assert.rejects(cos.storage().writeSanitizedImages(lease, variants), unavailable)
    assert.deepEqual(cos.writes, [full])
    assert.deepEqual(cos.requests, [`PUT ${full}`, `HEAD ${full}`])
  }

  const cos = derivationCos()
  const changed = cos.storage((key, put) => {
    const response = put()
    cos.objects.get(key)?.headers.set('etag', '"different-entity"')
    return response
  })
  await assert.rejects(changed.writeSanitizedImages(lease, variants), unavailable)
  assert.deepEqual(cos.requests, [`PUT ${full}`, `HEAD ${full}`])
})

it('过期租约拒收迟到的读写结果，已到 COS 的写入保留原登记键', async () => {
  let time = now
  const bytes = new ReadableStream({
    pull: (controller) => {
      time = lease.writeUntilMs
      controller.enqueue(Buffer.from('abc'))
      controller.close()
    },
  }, { highWaterMark: 0 })
  const read = createCosDerivationStorage({
    ...options(async () => new Response(bytes, { headers: { 'etag': etag, 'content-length': '3' } })),
    now: () => time,
  })
  await assert.rejects(read.readSealedImage(lease), unavailable)
  assert.equal(time, lease.writeUntilMs)

  time = now
  const cos = derivationCos()
  const late = Promise.withResolvers<Response>()
  const storage = cos.storage((key, put) => {
    assert.equal(key, full)
    time = lease.writeUntilMs
    late.resolve(put())
    throw new Error('COS 在租约过期时完成写入，调用方已超时')
  }, () => time)
  await assert.rejects(storage.writeSanitizedImages(lease, variants), unavailable)
  assert.equal((await late.promise).status, 200)
  await assert.rejects(storage.writeSanitizedImages(lease, variants), unavailable)
  assert.deepEqual(cos.requests, [`PUT ${full}`])
  assert.deepEqual(cos.writes, [full])
})

it('Node 原生 fetch 向环回替身发送精确请求体，拒绝跟随封存重定向', async (context) => {
  const requests: string[] = []
  let redirect = false
  const objects = new Map<string, { body: Buffer, headers: Record<string, string> }>()
  const server = createServer(async (req, res) => {
    const path = req.url ?? ''
    requests.push(`${req.method} ${path}`)
    if (req.method === 'GET' && path === `/${sealed}`) {
      if (redirect) {
        res.writeHead(302, { location: '/redirected' }).end()
        return
      }
      const encodings = req.headers['accept-encoding']?.split(',').map(value => value.trim())
      if (req.headers['if-match'] !== etag || req.headers.range !== 'bytes=0-2' || !encodings?.every(value => value === 'identity')) {
        res.writeHead(412).end()
        return
      }
      res.writeHead(206, { 'etag': etag, 'content-length': '3', 'content-range': 'bytes 0-2/3' }).end('abc')
      return
    }
    if (req.method === 'PUT' && (path === `/${full}` || path === `/${thumb}`)) {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(chunk)
      }
      const body = Buffer.concat(chunks)
      const expected = path === `/${full}` ? variants.full : variants.thumb
      const headers = {
        'etag': '"stored-etag"',
        'content-length': String(body.length),
        'content-type': expected.metadata.mime,
        'x-cos-meta-content-sha256': createHash('sha256').update(body).digest('hex'),
      }
      if (Object.entries(headers).some(([name, value]) => name !== 'etag' && req.headers[name] !== value)
        || req.headers['x-cos-forbid-overwrite'] !== 'true' || req.headers['x-cos-acl'] !== 'private'
        || req.headers['content-md5'] !== createHash('md5').update(body).digest('base64')) {
        res.writeHead(400).end()
        return
      }
      objects.set(path, { body, headers })
      res.writeHead(200, { 'etag': headers.etag, 'content-length': '0' }).end()
      return
    }
    const stored = objects.get(path)
    if (req.method === 'HEAD' && stored && req.headers['if-match'] === stored.headers.etag) {
      res.writeHead(200, stored.headers).end()
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  context.after(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const storage = createCosDerivationStorage(options((input, init) => {
    const { url } = verifyRequest(input, init)
    return fetch(new URL(url.pathname, `http://127.0.0.1:${address.port}`), init)
  }))
  assert.deepEqual(await storage.readSealedImage(lease), Buffer.from('abc'))
  assert.deepEqual(await storage.writeSanitizedImages(lease, variants), metadata)
  assert.deepEqual(objects.get(`/${full}`)?.body, variants.full.bytes)
  assert.deepEqual(objects.get(`/${thumb}`)?.body, variants.thumb.bytes)
  redirect = true
  await assert.rejects(storage.readSealedImage(lease), unavailable)
  assert.deepEqual(requests, [`GET /${sealed}`, `PUT /${full}`, `HEAD /${full}`, `PUT /${thumb}`, `HEAD /${thumb}`, `GET /${sealed}`])
})
