import type { WechatImageReviewOptions } from '../../server/adapters/cloudbase/business/community-media-review.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与 COS 签名契约在部署版本的 Node 上组合验收。
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { createWechatImageReviewer } from '../../server/adapters/cloudbase/business/community-media-review.ts'
import { createCosReviewReader, readCosReviewCredentials } from '../../server/adapters/cloudbase/media-cos/index.ts'

const appId = 'wx0123456789abcdef'
const appSecret = 'fake-app-secret'
const bucket = 'example-media-1250000000'
const region = 'ap-shanghai'
const origin = `https://${bucket}.cos.${region}.myqcloud.com`
const input = { authorOpenId: 'o4_t144jTUSEoxydysUA2E234_tc', fullKey: 'community-media/derived/attempt-1/full' }
const traceId = '60f96f1d-3845297a-1976a3ae'
const submitted = { status: 'submitted', traceId }
const unavailable = { status: 'unavailable' }
const signedUrl = `${origin}/${input.fullKey}?q-signature=fake-signature&x-cos-security-token=private-session`
const epoch = 1_790_000_000
const credentials = { TmpSecretId: 'temporary-id', TmpSecretKey: 'synthetic-signing-key', Token: 'synthetic+session/token==' }

function token(value: string, lifetime = 7200) {
  return Response.json({ access_token: value, expires_in: lifetime })
}

function reviewer(fetch: typeof globalThis.fetch, overrides: Partial<WechatImageReviewOptions> = {}) {
  return createWechatImageReviewer({
    appId,
    appSecret,
    fetch,
    reviewReader: { signReviewGet: async () => signedUrl },
    ...overrides,
  })
}

test('图片审核把绑定的净化大图签名及当前版作者发给固定微信 V2 入口', async () => {
  let cosRequests = 0
  const reviewReader = createCosReviewReader({
    bucket,
    region,
    now: () => epoch * 1000,
    credentials: () => readCosReviewCredentials({ Credentials: credentials, ExpiredTime: epoch + 2400 }),
    fetch: async () => {
      cosRequests++
      throw new Error('本地签发无需访问 COS')
    },
  })
  let requests = 0
  const submit = reviewer(async (target, init) => {
    requests++
    const url = new URL(String(target))
    const body = JSON.parse(String(init?.body))
    assert.equal(url.origin, 'https://api.weixin.qq.com')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'error')
    assert.ok(init?.signal instanceof AbortSignal)
    assert.equal(new Headers(init.headers).get('content-type'), 'application/json')
    if (requests === 1) {
      assert.equal(url.pathname, '/cgi-bin/stable_token')
      assert.equal(url.search, '')
      assert.deepEqual(body, { grant_type: 'client_credential', appid: appId, secret: appSecret, force_refresh: false })
      return token('private-token')
    }
    assert.equal(url.pathname, '/wxa/media_check_async')
    assert.deepEqual([...url.searchParams], [['access_token', 'private-token']])
    const mediaUrl = new URL(body.media_url)
    assert.deepEqual(body, { media_url: mediaUrl.href, version: 2, scene: 3, media_type: 2, openid: input.authorOpenId })
    assert.equal(mediaUrl.origin, origin)
    assert.equal(mediaUrl.pathname, `/${input.fullKey}`)
    assert.equal(mediaUrl.searchParams.get('q-key-time'), `${epoch};${epoch + 2400}`)
    assert.equal(mediaUrl.searchParams.get('x-cos-security-token'), credentials.Token)
    assert.match(mediaUrl.searchParams.get('q-signature') ?? '', /^[a-f0-9]{40}$/)
    assert.ok(!mediaUrl.href.includes(credentials.TmpSecretKey))
    return Response.json({ errcode: 0, trace_id: traceId, errmsg: 'ignored' })
  }, { reviewReader })
  assert.deepEqual(await submit(input), submitted)
  assert.equal(requests, 2)
  assert.equal(cosRequests, 0)
})

test('并行图片审核合并取证、忽略迟到的旧凭证错误并提前过期', async () => {
  let now = 100_000
  let tokenRequests = 0
  const used: (string | null)[] = []
  const bothChecked = Promise.withResolvers<void>()
  const firstToken = Promise.withResolvers<void>()
  const lateRejection = Promise.withResolvers<void>()
  const submit = reviewer(async (target) => {
    const url = new URL(String(target))
    if (url.pathname === '/cgi-bin/stable_token') {
      const request = ++tokenRequests
      if (request === 1) {
        await firstToken.promise
      }
      return token(`token-${request}`, 10)
    }
    const accessToken = url.searchParams.get('access_token')
    used.push(accessToken)
    if (accessToken === 'token-1') {
      if (used.length === 1) {
        await bothChecked.promise
      }
      else {
        bothChecked.resolve()
        await lateRejection.promise
      }
      return Response.json({ errcode: 40001 })
    }
    return Response.json({ errcode: 0, trace_id: traceId })
  }, { now: () => now })
  const first = submit(input)
  const second = submit(input)
  firstToken.resolve()
  try {
    assert.deepEqual(await first, submitted)
    assert.equal(tokenRequests, 2)
  }
  finally {
    lateRejection.resolve()
  }
  assert.deepEqual(await second, submitted)
  assert.deepEqual(used, ['token-1', 'token-1', 'token-2', 'token-2'])
  now += 8999
  assert.deepEqual(await submit(input), submitted)
  assert.equal(tokenRequests, 2)
  now++
  assert.deepEqual(await submit(input), submitted)
  assert.equal(tokenRequests, 3)
})

test('凭证错误最多重试一次，新请求可以重新取证', async () => {
  let tokenRequests = 0
  const used: (string | null)[] = []
  const submit = reviewer(async (target) => {
    const url = new URL(String(target))
    if (url.pathname === '/cgi-bin/stable_token') {
      return token(`token-${++tokenRequests}`)
    }
    const credential = url.searchParams.get('access_token')
    used.push(credential)
    if (credential === 'token-1' || credential === 'token-2') {
      return Response.json({ errcode: credential === 'token-1' ? 40014 : 42001 })
    }
    return Response.json({ errcode: 0, trace_id: traceId })
  })
  assert.deepEqual(await submit(input), unavailable)
  assert.deepEqual(used, ['token-1', 'token-2'])
  assert.deepEqual(await submit(input), submitted)
  assert.deepEqual(used, ['token-1', 'token-2', 'token-3'])
})

test('取证过期或失败时不提交，后续调用可恢复', async () => {
  let now = 100_000
  let tokenRequests = 0
  let checks = 0
  const submit = reviewer(async (target) => {
    if (new URL(String(target)).pathname !== '/cgi-bin/stable_token') {
      checks++
      return Response.json({ errcode: 0, trace_id: traceId })
    }
    tokenRequests++
    if (tokenRequests === 1) {
      now += 900
      return token('late-token', 1)
    }
    if (tokenRequests === 2) {
      throw new Error('取证传输未授权')
    }
    return token('fresh-token')
  }, { now: () => now })
  assert.deepEqual(await submit(input), unavailable)
  assert.deepEqual(await submit(input), unavailable)
  assert.equal(checks, 0)
  assert.deepEqual(await submit(input), submitted)
  assert.equal(checks, 1)
})

test('额度、权限、访问超时及不明申请结果统一为暂不可用且不重发', async (t) => {
  const log = t.mock.method(console, 'log', () => {})
  const error = t.mock.method(console, 'error', () => {})
  const warn = t.mock.method(console, 'warn', () => {})
  let tokenRequests = 0
  let checks = 0
  let respond: () => Response
  const submit = reviewer(async (target) => {
    if (new URL(String(target)).pathname === '/cgi-bin/stable_token') {
      tokenRequests++
      return token('private-token')
    }
    checks++
    return respond()
  })
  const cases = [
    ...[-1, 40003, 40164, 43104, 44991, 45009, 48001, 61010, 87020].map(errcode => () => Response.json({ errcode, trace_id: traceId })),
    ...[401, 403, 429, 503].map(status => () => Response.json({ errcode: 40001 }, { status })),
    ...[undefined, '', ' ', 'bad/id', 'trace\n', 'a'.repeat(129), 1].map(trace_id => () => Response.json({ errcode: 0, trace_id })),
    () => Response.json({ trace_id: traceId }),
    () => Response.json({ errcode: '0', trace_id: traceId }),
    () => Response.json({ errcode: 40001, trace_id: traceId }),
    () => new Response('{'),
    () => { throw new Error(`传输被拒绝 ${appSecret} private-token ${signedUrl}`) },
  ]
  for (const testCase of cases) {
    respond = testCase
    assert.deepEqual(await submit(input), unavailable)
  }
  assert.equal(checks, cases.length)
  assert.equal(tokenRequests, 1)
  assert.equal(log.mock.callCount() + error.mock.callCount() + warn.mock.callCount(), 0)
})

test('媒体申请传输超时取消该请求且不重新提交', async () => {
  let checks = 0
  let aborts = 0
  const submit = reviewer(async (target, init) => {
    if (new URL(String(target)).pathname === '/cgi-bin/stable_token') {
      return token('private-token')
    }
    checks++
    const signal = init?.signal
    assert.ok(signal)
    signal.addEventListener('abort', () => {
      aborts++
    }, { once: true })
    await setTimeout(500, undefined, { signal })
    return Response.json({ errcode: 0, trace_id: traceId })
  }, { timeoutMs: 10 })
  assert.deepEqual(await submit(input), unavailable)
  assert.equal(checks, 1)
  assert.equal(aborts, 1)
})

test('非法作者、非净化大图键及不匹配的签名地址不调用微信', async () => {
  let cosCalls = 0
  let wechatCalls = 0
  let mediaUrl = signedUrl
  const submit = reviewer(async () => {
    wechatCalls++
    throw new Error('微信传输未授权')
  }, {
    reviewReader: {
      async signReviewGet() {
        cosCalls++
        return mediaUrl
      },
    },
  })
  for (const authorOpenId of ['', ' ', 'name another', 'id\n', 'a'.repeat(129)]) {
    assert.deepEqual(await submit({ ...input, authorOpenId }), unavailable)
  }
  for (const fullKey of [
    signedUrl,
    'community-media/staging/attempt-1',
    'community-media/sealed/attempt-1',
    'community-media/derived/attempt-1/thumb',
    'community-media/derived/../full',
  ]) {
    assert.deepEqual(await submit({ ...input, fullKey }), unavailable)
  }
  assert.equal(cosCalls, 0)
  const invalidUrls = [
    signedUrl.replace('https:', 'http:'),
    signedUrl.replace('.myqcloud.com', '.myqcloud.com.invalid'),
    signedUrl.replace('https://', 'https://user@'),
    signedUrl.replace('/full', '/thumb'),
    signedUrl.replace('attempt-1', 'attempt-2'),
    signedUrl.replace('?q-signature=fake-signature&', '?'),
    signedUrl.replace('&x-cos-security-token=private-session', ''),
  ]
  for (const invalid of invalidUrls) {
    mediaUrl = invalid
    assert.deepEqual(await submit(input), unavailable)
  }
  assert.equal(cosCalls, invalidUrls.length)
  assert.equal(wechatCalls, 0)
})

test('STS 凭据缺少可信到期时间或不足 40 分钟时不签发也不提交', async () => {
  let wechatCalls = 0
  const noWechat: typeof fetch = async () => {
    wechatCalls++
    throw new Error('微信传输未授权')
  }
  const signed = (result: unknown) => createCosReviewReader({
    bucket,
    region,
    now: () => epoch * 1000,
    credentials: () => readCosReviewCredentials(result),
  })
  for (const ExpiredTime of [undefined, String(epoch + 3600), epoch + 2399, epoch + 3600.5]) {
    const reviewReader = signed({ Credentials: credentials, ExpiredTime })
    assert.deepEqual(await reviewer(noWechat, { reviewReader })(input), unavailable)
  }
  for (const role of [undefined, { ...credentials, Token: '' }]) {
    const reviewReader = signed({ Credentials: role, ExpiredTime: epoch + 3600 })
    assert.deepEqual(await reviewer(noWechat, { reviewReader })(input), unavailable)
  }
  const reviewReader = createCosReviewReader({
    bucket,
    region,
    now: () => epoch * 1000,
    credentials: () => {
      throw new Error(`拒绝扮演角色 ${credentials.TmpSecretKey}`)
    },
  })
  assert.deepEqual(await reviewer(noWechat, { reviewReader })(input), unavailable)
  assert.equal(wechatCalls, 0)
})
