import type { ScfMaintenanceInvocation, ScfMaintenanceOptions } from '../../server/adapters/cloudbase/media-maintenance/runtime/scf.mts'
import type { MediaStore } from '../../server/modules/community-media/index.ts'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { deflateSync } from 'node:zlib'
import { createScfMediaMaintenance } from '../../server/adapters/cloudbase/media-maintenance/runtime/scf.mts'
import { pngChunk } from '../../server/adapters/cloudbase/media-processing/tests/fixtures.ts'
import { appId, fixture, openId } from '../community-media-review/fixture.ts'

export const cosBucket = 'maintenance-test-1250000000'
export const roleArn = 'qcs::cam::uin/10001:roleName/MediaReviewOnly'
export const functionTimeoutMs = 30_000
export const reserveMs = 1_000
export const nowMs = Date.UTC(2026, 0, 2, 3, 4, 5)
export const sealedKey = (id: string) => `community-media/sealed/${id}`
export function context(suffix = '1') {
  return {
    time_limit_in_ms: functionTimeoutMs,
    TENCENTCLOUD_SECRETID: `SCF-${suffix}`,
    TENCENTCLOUD_SECRETKEY: `scf-private-${suffix}`,
    TENCENTCLOUD_SESSIONTOKEN: `scf-token-${suffix}`,
  }
}

export function png() {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])),
    pngChunk('tEXt', Buffer.from('Author\0Private camera owner')),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 10, 20, 30, 255]))),
    pngChunk('IEND'),
  ])
}

interface Request {
  url: URL
  method: string
  key: string
  headers: Headers
  body: RequestInit['body']
  signal: AbortSignal
}

interface StoredObject {
  bytes: Buffer
  headers: Headers
}

export function setup() {
  const f = fixture()
  f.advance(nowMs - f.now())
  const source = new Map<string, Buffer>()
  const derived = new Map<string, StoredObject>()
  const requests = { cos: [] as Request[], sts: [] as Request[], wechat: [] as Request[], open: [] as ScfMaintenanceInvocation[] }
  const hooks: {
    cos?: (request: Request) => Promise<Response | undefined> | Response | undefined
    sts?: (request: Request) => Promise<Response | undefined> | Response | undefined
    wechat?: (request: Request) => Promise<Response | undefined> | Response | undefined
  } = {}

  function transport(kind: 'cos' | 'sts' | 'wechat', respond: (request: Request) => Response): typeof fetch {
    return async (input, options) => {
      f.assertOutsideTransaction()
      assert.ok(options?.signal && options.redirect === 'error')
      const url = new URL(input as string | URL)
      const request = {
        url,
        method: options.method ?? 'GET',
        key: url.pathname.slice(1),
        headers: new Headers(options.headers),
        body: options.body,
        signal: options.signal,
      }
      requests[kind].push(request)
      return await hooks[kind]?.(request) ?? respond(request)
    }
  }

  const cosFetch = transport('cos', ({ url, method, key, headers, body }) => {
    assert.equal(url.hostname, `${cosBucket}.cos.ap-shanghai.myqcloud.com`)
    assert.ok(headers.get('x-cos-security-token')?.startsWith('scf-token-'))
    if (method === 'GET' && key) {
      const bytes = source.get(key)
      assert.ok(bytes)
      assert.equal(headers.get('if-match'), 'etag')
      assert.equal(headers.get('range'), `bytes=0-${bytes.length - 1}`)
      assert.equal(f.inspect().objects.get(key)?.kind, 'sealed')
      return new Response(bytes, { headers: { 'etag': 'etag', 'content-length': String(bytes.length) } })
    }
    if (method === 'PUT') {
      assert.equal(headers.get('x-cos-forbid-overwrite'), 'true')
      assert.equal(headers.get('x-cos-acl'), 'private')
      assert.equal(f.inspect().objects.get(key)?.kind, 'derived')
      const metadata = new Headers(headers)
      metadata.set('etag', 'written')
      assert.equal(derived.has(key), false)
      derived.set(key, { bytes: Buffer.from(body as Uint8Array), headers: metadata })
      return new Response(null, { headers: { etag: 'written' } })
    }
    if (method === 'HEAD') {
      const stored = derived.get(key)
      return stored ? new Response(null, { headers: stored.headers }) : new Response(null, { status: 404 })
    }
    if (method === 'DELETE') {
      return source.delete(key) || derived.delete(key)
        ? new Response(null, { status: 204 })
        : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    }
    throw new Error('unexpected COS request')
  })

  function stsResponse(lifetimeSeconds: number) {
    return Response.json({ Response: {
      Credentials: { TmpSecretId: 'review-id', TmpSecretKey: 'review-secret', Token: 'review-token' },
      ExpiredTime: Math.floor(f.now() / 1000) + lifetimeSeconds,
    } })
  }

  const stsFetch = transport('sts', ({ url, headers, body }) => {
    assert.equal(url.href, 'https://sts.tencentcloudapi.com/')
    assert.equal(headers.get('x-tc-action'), 'AssumeRole')
    assert.equal(headers.get('x-tc-region'), 'ap-shanghai')
    assert.equal(headers.get('x-tc-version'), '2018-08-13')
    assert.deepEqual(JSON.parse(String(body)), { RoleArn: roleArn, RoleSessionName: 'precision-media-review', DurationSeconds: 3600 })
    return stsResponse(3600)
  })

  const traceIds: string[] = []
  const wechatFetch = transport('wechat', ({ url, body }) => {
    const payload = JSON.parse(String(body))
    assert.equal(url.origin, 'https://api.weixin.qq.com')
    if (url.pathname === '/cgi-bin/stable_token') {
      assert.equal(payload.appid, appId)
      assert.equal(payload.force_refresh, false)
      return Response.json({ access_token: 'private-wechat-token', expires_in: 7200 })
    }
    assert.equal(url.pathname, '/wxa/media_check_async')
    assert.equal(url.searchParams.get('access_token'), 'private-wechat-token')
    const signed = new URL(payload.media_url)
    assert.equal(signed.hostname, `${cosBucket}.cos.ap-shanghai.myqcloud.com`)
    const key = signed.pathname.slice(1)
    assert.ok(key.endsWith('/full'))
    assert.equal(signed.searchParams.get('x-cos-security-token'), 'review-token')
    assert.equal(signed.searchParams.get('q-ak'), 'review-id')
    const [start, end] = signed.searchParams.get('q-sign-time')!.split(';').map(Number)
    assert.equal(end - start, 40 * 60)
    assert.deepEqual(payload, { media_url: signed.href, media_type: 2, version: 2, scene: 3, openid: openId })
    const image = [...f.inspect().images.values()].find(image => image.state === 'bound' && image.variants?.full.key === key)
    assert.ok(image?.state === 'bound' && image.variants && image.sealed === null)
    assert.equal(derived.get(key)?.headers.get('x-cos-meta-content-sha256'), image.variants.full.contentDigest)
    assert.equal(derived.get(image.variants.thumb.key)?.headers.get('etag'), 'written')
    const traceId = `trace-${traceIds.length + 1}`
    traceIds.push(traceId)
    return Response.json({ errcode: 0, trace_id: traceId })
  })

  const media: MediaStore = {
    transaction: f.transaction,
    async scanCleanup({ nowMs, limit }) {
      return [...f.inspect().objects.values()]
        .filter(object => object.cleanupAtMs !== null && object.cleanupAtMs <= nowMs)
        .slice(0, limit)
        .map(object => ({ kind: 'object', id: object.key }))
    },
  }
  let nonce = 0
  const options: ScfMaintenanceOptions = {
    appId,
    appSecret: 'wechat-app-secret',
    bucket: cosBucket,
    region: 'ap-shanghai',
    downloadBaseUrl: 'https://media.test.invalid',
    reviewRoleArn: roleArn,
    functionTimeoutMs,
    reserveMs,
    reviewLeaseMs: functionTimeoutMs,
    mediaLeaseMs: functionTimeoutMs,
    now: f.now,
    randomId: () => `maintenance-${++nonce}`,
    async openPersistence(invocation) {
      requests.open.push(invocation)
      return { imageReview: f.store, media, purgeExpired: async () => 0 }
    },
    cosFetch,
    stsFetch,
    wechatFetch,
  }

  async function submit(images: Record<string, Buffer>) {
    await f.submit(Object.keys(images))
    await f.transaction(async (tx) => {
      for (const [id, bytes] of Object.entries(images)) {
        source.set(sealedKey(id), bytes)
        const image = await tx.getImage(id)
        assert.ok(image?.state === 'bound' && image.sealed)
        await tx.putImage({ ...image, sealed: { ...image.sealed, sizeBytes: bytes.length } })
      }
    })
  }

  return { f, source, derived, requests, hooks, options, media, traceIds, stsResponse, submit, create: (overrides: Partial<ScfMaintenanceOptions> = {}) => createScfMediaMaintenance({ ...options, ...overrides }) }
}
