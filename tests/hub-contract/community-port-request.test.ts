import type { HubCommunityBinding } from '../../src/platform/hub/community-port.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scopedRequest } from '../../src/platform/hub/community-port.ts'
import { requestPolicy } from '../../src/platform/hub/transport.ts'

/*
 * `scopedRequest` 是社区写请求的最后一道出站闸门，此前没有任何测试覆盖它，
 * 于是「DELETE 不带动作键」这个错误假设一路发到 Hub 变成 422。
 * 这里固定住契约要求：帖子与回复的 DELETE 必须带 `Idempotency-Key`，
 * 草稿图片取消以路径 ID 为幂等键、不带动作键也必须放行。
 */
const BASE = 'https://hub.example.invalid'
const PREFIX = '/precision-speed/community'
const ROOT = `${BASE}${PREFIX}`
const KEY = 'd0000000-0000-4000-8000-0000000000aa'
const CONSENT = { 'Cache-Control': 'no-store' }

const binding: Pick<HubCommunityBinding, 'access' | 'requiresAction' | 'requiresRevision'> = {
  // 帖子、回复与草稿图片都按成员路由放行；这里只验证头策略，不重复路由白名单。
  access: () => 'member',
  requiresAction: ({ method }) => method === 'POST',
  requiresRevision: ({ method, path }) => method === 'DELETE' && /^\/posts\/[^/]+$/.test(path),
}

function request(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, headers: Record<string, string>, body?: HubHttpRequest['body']) {
  return scopedRequest(BASE, PREFIX, binding, 'member', {
    url: `${ROOT}${path}`,
    method,
    headers,
    ...(body ? { body } : {}),
    ...requestPolicy,
  })
}

type HubHttpRequest = Parameters<typeof scopedRequest>[4]

test('帖子删除同时带动作键与版本前置条件才放行出站', () => {
  const outgoing = request('DELETE', '/posts/p1', { ...CONSENT, 'Idempotency-Key': KEY, 'X-Expected-Revision': '3' })
  assert.ok(outgoing, '带动作键与版本的帖子删除必须放行')
  // 两个前置条件是独立的：动作键不能顶替版本，版本也不能顶替动作键。
  assert.equal(outgoing.headers['Idempotency-Key'], KEY)
  assert.equal(outgoing.headers['X-Expected-Revision'], '3')
})

test('帖子删除缺动作键时不构造出站请求', () => {
  assert.equal(request('DELETE', '/posts/p1', { ...CONSENT, 'X-Expected-Revision': '3' }), undefined)
})

test('帖子删除缺版本前置条件时不构造出站请求', () => {
  assert.equal(request('DELETE', '/posts/p1', { ...CONSENT, 'Idempotency-Key': KEY }), undefined)
})

test('回复删除要求动作键，且不要求版本前置条件', () => {
  const outgoing = request('DELETE', '/replies/r1', { ...CONSENT, 'Idempotency-Key': KEY })
  assert.ok(outgoing, '回复删除仍必须能出站')
  assert.equal(outgoing.headers['Idempotency-Key'], KEY)
  assert.equal(outgoing.headers['X-Expected-Revision'], undefined)
})

test('草稿图片取消以路径 ID 为幂等键，不带动作键也必须放行', () => {
  const outgoing = request('DELETE', '/me/drafts/d1/images/i1', { ...CONSENT })
  assert.ok(outgoing, '取消未封存槽位不应被动作键策略拦死')
  assert.equal(outgoing.headers['Idempotency-Key'], undefined)
})

test('动作键只接受可打印 ASCII，且删除同样要求成员身份', () => {
  assert.equal(request('DELETE', '/posts/p1', { ...CONSENT, 'Idempotency-Key': '带中文', 'X-Expected-Revision': '3' }), undefined)
  const guest = scopedRequest(BASE, PREFIX, binding, 'guest', {
    url: `${ROOT}/posts/p1`,
    method: 'DELETE',
    headers: { ...CONSENT, 'Idempotency-Key': KEY, 'X-Expected-Revision': '3' },
    ...requestPolicy,
  })
  assert.equal(guest, undefined)
})

test('末尾守卫仍拦掉借通用出口携带的其它应用头（如 Authorization）', () => {
  // 这条守卫的原意是「不许用社区出口夹带应用头」。放宽 DELETE 的动作键时不能一并放宽它：
  // 只有 Idempotency-Key 与 X-Expected-Revision 会被写入放行头，其余一律拦下。
  assert.equal(request('DELETE', '/posts/p1', {
    ...CONSENT,
    'Idempotency-Key': KEY,
    'X-Expected-Revision': '3',
    'Authorization': 'Bearer fixture',
  }), undefined)
  // POST 同样不能夹带。
  assert.equal(request('POST', '/posts', {
    ...CONSENT,
    'Content-Type': 'application/json',
    'Idempotency-Key': KEY,
    'Authorization': 'Bearer fixture',
  }, { draftId: 'd1', category: 'networkExperience', title: 't', body: 'b' }), undefined)
})
