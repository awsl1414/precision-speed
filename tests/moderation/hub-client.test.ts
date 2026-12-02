/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { HubCommunityPort, HubSessionSnapshot } from '../../src/platform/hub/community-port.ts'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ModerationError } from '../../src/features/moderation/client.ts'
import { createHubModerationClient } from '../../src/features/moderation/hub-client.ts'
import { isUnauthorized } from '../../src/platform/hub/protocol.ts'

const origin = 'https://hub.example.test'
const base = `${origin}/api/v1/apps/precision-speed`
const root = `${base}/precision-speed/community`
const time = 1_800_000_000_000
const reporter = '11111111-1111-4111-8111-111111111111'
const maintainer = '22222222-2222-4222-8222-222222222222'
const handle = (generation = 1, userId = reporter) => `hub:${generation}:${userId}`
const mutation = { requestId: 'ps-report-1', startedAtMs: time }
const target = { targetType: 'reply', targetId: 'reply/1', reason: 'personalInfo' } as const
const report = {
  reportId: '0f0f0f0f-0000-4000-8000-000000000001',
  targetType: 'post',
  preview: '预览文字',
  reason: 'spam',
  reportedAtMs: time - 1000,
}
const jsonHeaders = { 'Content-Type': 'application/json', 'X-Request-Id': 'synthetic', 'Cache-Control': 'no-store' }
const page = (items: unknown[], nextCursor: string | null = null, asOfMs = time) => ({ items, nextCursor, asOfMs })
function response(status: number, body: unknown, extra: Record<string, string> = {}): HubHttpResponse {
  return { status, headers: { ...jsonHeaders, ...extra }, body }
}
const fault = (status: number, code: string) => response(status, { code, message: 'provider text must not escape', details: null })
const unauthorized = () => response(401, { code: 'unauthorized', message: 'provider text must not escape', details: null }, { 'WWW-Authenticate': 'Bearer' })

function fixture(initial: HubSessionSnapshot = { kind: 'member', generation: 1, userId: reporter }) {
  let session = initial
  const listeners = new Set<() => void>()
  const requests: HubHttpRequest[] = []
  const queue: Array<HubHttpResponse | Error> = []
  let terminations = 0
  const port: HubCommunityPort = {
    appBase: base,
    environment: 'test',
    current: () => session,
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    requestOnce(reported, input, onTermination) {
      // 端口只接受当前代次的快照；与 B6 内核一致，失配时直接拒绝而不排队。
      assert.deepEqual(reported, session)
      requests.push(input)
      const next = queue.shift()
      assert.ok(next, `unexpected ${input.method} ${input.url}`)
      let cancelled = false
      return {
        result: (next instanceof Error ? Promise.reject(next) : Promise.resolve(next)).then((reply) => {
          if (!cancelled && reply.status === 401) {
            terminations++
            session = { kind: 'unavailable', generation: reported.generation + 1 }
            listeners.forEach(listener => listener())
            onTermination?.(isUnauthorized(reply) ? 'unauthorized' : 'invalid-401')
            throw new Error('session terminated')
          }
          return reply
        }),
        cancel: () => { cancelled = true },
      }
    },
  }
  return { port, requests, queue, terminations: () => terminations }
}

async function failure(promise: Promise<unknown>, code: string, retryable?: boolean) {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof ModerationError, `expected ModerationError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (retryable !== undefined) {
      assert.equal(error.retryable, retryable)
    }
    return true
  })
}

test('无会话、游客与过期句柄都不发请求，按需要登录拒绝', async () => {
  const offline = createHubModerationClient(undefined)
  await failure(offline.submit(target, handle(), mutation), 'UNAVAILABLE', true)
  await failure(offline.list({}, handle()), 'UNAVAILABLE', true)

  const guest = fixture({ kind: 'guest', generation: 1 })
  const client = createHubModerationClient(guest.port)
  await failure(client.submit(target, handle(), mutation), 'AUTH_REQUIRED', false)
  await failure(client.detail(report.reportId, handle()), 'AUTH_REQUIRED', false)
  // 换号后旧句柄必须失效，不能把请求记到新主体上。
  await failure(client.list({}, handle(1, maintainer)), 'AUTH_REQUIRED', false)
  await failure(client.list({}, handle(2)), 'AUTH_REQUIRED', false)
  assert.deepEqual(guest.requests, [])
})

test('举报提交按 Hub CreateReport 契约发出，201 与 200 分别是首次提交与重放', async () => {
  const f = fixture()
  const client = createHubModerationClient(f.port)
  f.queue.push(response(201, { result: 'submitted', reportId: report.reportId }))
  assert.deepEqual(
    await client.submit(target, handle(), mutation),
    { result: 'submitted', reportId: report.reportId },
  )
  const sent = f.requests[0]!
  assert.equal(sent.method, 'POST')
  assert.equal(sent.url, `${root}/reports`)
  assert.deepEqual(sent.body, { targetType: 'reply', targetId: 'reply/1', reason: 'personalInfo' })
  assert.deepEqual(sent.headers, {
    'Cache-Control': 'no-store',
    'Idempotency-Key': mutation.requestId,
    'X-Mutation-Started-At-Ms': String(time),
    'Content-Type': 'application/json',
  })
  assert.deepEqual([sent.cache, sent.redirect, sent.retries, sent.credentials], ['no-store', 'error', 0, 'omit'])

  f.queue.push(response(200, { result: 'duplicate', reportId: report.reportId }))
  assert.equal((await client.submit(target, handle(), { ...mutation, requestId: 'ps-report-2' })).result, 'duplicate')
})

test('Hub 错误信封映射成页面错误码，不透出服务端文案', async () => {
  const f = fixture()
  const client = createHubModerationClient(f.port)

  // 举报自己的内容：Hub 回 403 且无 details，页面对应不可重试的 FORBIDDEN。
  f.queue.push(fault(403, 'forbidden'))
  await failure(client.submit(target, handle(), mutation), 'FORBIDDEN', false)

  f.queue.push(fault(503, 'service_unavailable'))
  await failure(client.submit(target, handle(), mutation), 'UNAVAILABLE', true)

  f.queue.push(fault(422, 'invalid_input'))
  await failure(client.list({}, handle()), 'BAD_REQUEST', false)

  f.queue.push(fault(404, 'not_found'))
  await failure(client.detail(report.reportId, handle()), 'NOT_FOUND', false)

  // 依赖故障归为可重试的不可用；不符合信封的正文属于协议失败（不可重试），都不透出服务端文本。
  f.queue.push(fault(500, 'internal_error'))
  await failure(client.list({}, handle()), 'UNAVAILABLE', true)
  f.queue.push(response(403, { code: 'forbidden', message: 'provider text', details: { extra: true } }))
  await failure(client.list({}, handle()), 'UNAVAILABLE')

  // 结构不合法的成功载荷同样是协议失败（不可重试），不返回半截数据。
  f.queue.push(response(200, page([{ ...report, state: 'processed' }])))
  await failure(client.list({}, handle()), 'UNAVAILABLE', false)
})

test('401 由内核终止会话，页面拿到需要登录并只触发一次失效', async () => {
  const f = fixture()
  const client = createHubModerationClient(f.port)
  f.queue.push(unauthorized())
  await failure(client.submit(target, handle(), mutation), 'AUTH_REQUIRED', false)
  assert.equal(f.terminations(), 1)
  // 会话已失效，后续调用不再发请求。
  await failure(client.submit(target, handle(), mutation), 'AUTH_REQUIRED', false)
  assert.equal(f.requests.length, 1)
})

test('维护三路径按 Hub 契约发出，投影只保留页面需要的字段', async () => {
  const f = fixture({ kind: 'member', generation: 1, userId: maintainer })
  const client = createHubModerationClient(f.port)

  f.queue.push(response(200, page([
    { ...report, state: 'pending' },
    { ...report, reportId: `${report.reportId}`.replace('0001', '0002'), state: 'processed', outcome: 'takenDown' },
  ], 'next-page')))
  const listed = await client.list({ state: 'pending', limit: 20 }, handle(1, maintainer))
  assert.equal(f.requests[0]!.url, `${root}/reports?limit=20&state=pending`)
  assert.equal(f.requests[0]!.method, 'GET')
  assert.deepEqual(f.requests[0]!.headers, { 'Cache-Control': 'no-store' })
  assert.equal(f.requests[0]!.body, undefined)
  assert.deepEqual(listed, {
    items: [
      { ...report, state: 'pending' },
      { ...report, reportId: `${report.reportId}`.replace('0001', '0002'), state: 'processed', outcome: 'takenDown' },
    ],
    nextCursor: 'next-page',
    asOfMs: time,
  })

  f.queue.push(response(200, {
    ...report,
    state: 'pending',
    targetRevision: 4,
    postId: report.reportId,
    category: 'networkExperience',
    title: '标题',
    body: '正文',
  }))
  const detail = await client.detail(report.reportId, handle(1, maintainer))
  assert.equal(f.requests[1]!.url, `${root}/reports/${report.reportId}`)
  assert.equal(detail.targetRevision, 4)
  assert.equal(detail.body, '正文')
  // Hub 举报详情不带图片引用；补空集合而不是伪造附件。
  assert.deepEqual(detail.imageIds, [])

  f.queue.push(response(200, { reportId: report.reportId, state: 'processed', outcome: 'targetRemoved', processedAtMs: time }))
  const resolved = await client.takeDown({ reportId: report.reportId, expectedTargetRevision: 4 }, handle(1, maintainer), { ...mutation, requestId: 'ps-resolve-1' })
  const resolvedCall = f.requests[2]!
  assert.equal(resolvedCall.method, 'POST')
  assert.equal(resolvedCall.url, `${root}/reports/${report.reportId}/resolution`)
  assert.deepEqual(resolvedCall.body, { expectedTargetRevision: 4 })
  assert.equal(resolvedCall.headers['Idempotency-Key'], 'ps-resolve-1')
  assert.deepEqual(resolved, { reportId: report.reportId, state: 'processed', outcome: 'targetRemoved', processedAtMs: time })
})

test('非法游标与非法动作键在发出前就拒绝', async () => {
  const f = fixture()
  const client = createHubModerationClient(f.port)
  await failure(client.list({ cursor: '' }, handle()), 'CURSOR_INVALID', false)
  await failure(client.submit(target, handle(), { requestId: 'has space', startedAtMs: time }), 'BAD_REQUEST', false)
  await failure(client.submit(target, handle(), { requestId: 'k', startedAtMs: -1 }), 'BAD_REQUEST', false)
  await failure(client.list({ limit: 51 }, handle()), 'BAD_REQUEST', false)
  assert.deepEqual(f.requests, [])
})

test('内核拒绝在途请求时折成不可用，不留悬挂 Promise', async () => {
  const f = fixture()
  const client = createHubModerationClient(f.port)
  f.queue.push(new Error('socket closed'))
  await failure(client.submit(target, handle(), mutation), 'UNAVAILABLE', true)
})
