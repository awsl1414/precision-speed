import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与云事件入口用例一起在 Node 内置运行器执行。
import { test } from 'node:test'
import { createWechatTextReviewer } from '../../server/adapters/cloudbase/business/community-review.ts'

const appId = 'wx-test-app'
const appSecret = 'fake-secret'
const input = { kind: 'replyBody', text: '测试内容' } as const

test('稳定凭据并发合并、按有效期缓存，凭据错误只重新取证一次', async () => {
  let now = 100_000
  let refreshes = 0
  let errorCode = 0
  const tokens: (string | null)[] = []
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/cgi-bin/stable_token') {
      assert.deepEqual(JSON.parse(String(init?.body)), { grant_type: 'client_credential', appid: appId, secret: appSecret, force_refresh: false })
      refreshes++
      return Response.json({ access_token: `token-${refreshes}`, expires_in: 10 })
    }
    const token = url.searchParams.get('access_token')
    tokens.push(token)
    return Response.json(token === 'token-1' || errorCode ? { errcode: errorCode || 40014 } : { errcode: 0, result: { suggest: 'pass' } })
  }
  const review = createWechatTextReviewer({ appId, appSecret, fetch, now: () => now })
  assert.deepEqual(await Promise.all([review('first', input), review('second', input)]), ['pass', 'pass'])
  assert.deepEqual(tokens, ['token-1', 'token-1', 'token-2', 'token-2'])
  assert.equal(refreshes, 2)
  now += 8000
  assert.equal(await review('first', input), 'pass')
  assert.equal(refreshes, 2)
  now += 2000
  assert.equal(await review('first', input), 'pass')
  assert.equal(refreshes, 3)
  errorCode = 42001
  assert.equal(await review('first', input), 'unavailable')
  assert.deepEqual(tokens.slice(-2), ['token-3', 'token-4'])
  assert.equal(refreshes, 4)
})

test('文本审核仅接受明确 pass，内容拒绝与平台异常按业务语义区分', async () => {
  let result: unknown
  let httpStatus = 200
  let malformed = false
  let refreshes = 0
  let checks = 0
  const fetch: typeof globalThis.fetch = async (target) => {
    if (new URL(String(target)).pathname === '/cgi-bin/stable_token') {
      refreshes++
      return Response.json({ access_token: 'token', expires_in: 7200 })
    }
    checks++
    return malformed ? new Response('{') : Response.json(result, { status: httpStatus })
  }
  const review = createWechatTextReviewer({ appId, appSecret, fetch })
  for (const [response, expected] of [
    [{ errcode: 0, result: { suggest: 'pass' } }, 'pass'],
    [{ errcode: 0, result: { suggest: 'review' } }, 'rejected'],
    [{ errcode: 0, result: { suggest: 'risky' } }, 'rejected'],
    [{ errcode: 87014 }, 'rejected'],
    [{ errcode: 61010, result: { suggest: 'pass' } }, 'unavailable'],
    [{ errcode: 45009 }, 'unavailable'],
    [{ errcode: '0', result: { suggest: 'pass' } }, 'unavailable'],
    [{ result: { suggest: 'pass' } }, 'unavailable'],
    [{ errcode: 0, result: { suggest: 'unknown' } }, 'unavailable'],
    [{ errcode: 0 }, 'unavailable'],
    [null, 'unavailable'],
  ] as const) {
    result = response
    assert.equal(await review('trusted', input), expected)
  }
  result = { errcode: 0, result: { suggest: 'pass' } }
  httpStatus = 503
  assert.equal(await review('trusted', input), 'unavailable')
  malformed = true
  assert.equal(await review('trusted', input), 'unavailable')
  assert.equal(await review(null, input), 'unavailable')
  const disabled = createWechatTextReviewer({ appId, appSecret: '  ', fetch })
  assert.equal(await disabled('trusted', input), 'unavailable')
  assert.equal(refreshes, 1)
  assert.equal(checks, 13)
})

test('取凭据异常与审核超时均失败关闭，后续调用可主动恢复', async () => {
  let mode: 'bad-token' | 'timeout' | 'pass' = 'bad-token'
  let checked = 0
  const fetch: typeof globalThis.fetch = async (target, init) => {
    if (new URL(String(target)).pathname === '/cgi-bin/stable_token') {
      return mode === 'bad-token'
        ? Response.json({ errcode: 40164, access_token: 'ignored', expires_in: 7200 })
        : Response.json({ access_token: 'token', expires_in: 7200 })
    }
    checked++
    if (mode === 'timeout') {
      const signal = init?.signal
      assert.ok(signal)
      return new Promise((_resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('审核请求未及时取消')), 200)
        signal.addEventListener('abort', () => {
          clearTimeout(deadline)
          reject(signal.reason)
        }, { once: true })
      })
    }
    return Response.json({ errcode: 0, result: { suggest: 'pass' } })
  }
  const review = createWechatTextReviewer({ appId, appSecret, fetch, timeoutMs: 10 })
  assert.equal(await review('trusted', input), 'unavailable')
  assert.equal(checked, 0)
  mode = 'timeout'
  assert.equal(await review('trusted', input), 'unavailable')
  assert.equal(checked, 1)
  mode = 'pass'
  assert.equal(await review('trusted', input), 'pass')
})
