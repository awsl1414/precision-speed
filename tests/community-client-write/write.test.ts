import type { CloudRequestV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区契约测试共用 Node 内置运行器。
import { test } from 'node:test'
import { createBusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import { createIdentityService } from '../../server/modules/identity/index.ts'
import { createMemoryIdentityStore } from '../../server/modules/identity/memory.ts'
import { createCommunityClient } from '../../src/features/community/index.ts'
import { bindCommunityOwnership } from '../../src/features/community/ownership.ts'
import { countCommunityText, formatTextLimitHint, textLimits, validatePostDraft, validateReplyDraft } from '../../src/features/community/text-draft.ts'
import { communityCommand, createCommunityWriter } from '../../src/features/community/write.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { dayMs, initialTime, fixture as memoryCommunity } from '../community-text/fixture.ts'

const appId = 'fixture-app'
const env = 'community-client-write-test'

function fixture(reviewText?: Parameters<typeof memoryCommunity>[0]) {
  let actor = 'a'
  let time = initialTime
  let id = 0
  const requests: CloudRequestV1[] = []
  const rows = memoryCommunity(reviewText)
  const now = () => time
  const handler = createBusinessHandler({
    appId,
    environmentId: env,
    readWechatContext: () => ({ APPID: appId, ENV: env, SOURCE: 'wx_client', OPENID: actor }),
    identity: createIdentityService({ store: createMemoryIdentityStore(), identityHashKey: new Uint8Array(32).fill(42), now }),
    community: rows.service,
    now,
  })
  let intercept: ((request: CloudRequestV1, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const cloud = createWechatCloud({ env, enabled: true }, {
    cloud: {
      init({ env: currentEnv }) { assert.equal(currentEnv, env) },
      async callFunction({ data, name }) {
        assert.equal(name, 'precision_business')
        const request = data.precisionBusinessRequest
        requests.push(structuredClone(request))
        const next = async () => ({ result: await handler(data) })
        return intercept ? intercept(request, next) : next()
      },
    },
  })
  const identity = createIdentityClient(cloud, now)
  const writer = createCommunityWriter(identity, cloud.call, now, () => `test-action-${++id}`)
  const reads = createCommunityClient(cloud.call)
  return {
    ...rows,
    requests,
    identity,
    writer,
    reads,
    intercept(value: typeof intercept) { intercept = value },
    setActor(value: string) { actor = value },
    advance(ms: number) {
      time += ms
      rows.advance(ms)
    },
  }
}

type Fixture = ReturnType<typeof fixture>

const draft = { draftId: 'test-draft', category: 'networkExperience', title: '社区测速', body: '分享晚高峰体验', imageIds: [], topics: [] } as const

async function openSession(f: Fixture) {
  const pending = f.identity.ensureSession('publish-post')
  await Promise.resolve()
  await f.identity.login()
  assert.equal((await pending).status, 'confirm-again')
}

async function publishFixture(f: Fixture) {
  const confirm = f.writer(() => {})
  const result = await confirm.confirm(communityCommand('community.submitPost', draft))
  assert.ok(result.status === 'saved')
  confirm.dispose()
  return result.data
}

test('先校验分类、去除首尾空白，并校验中英文长度边界', () => {
  assert.deepEqual(validatePostDraft('draft', { ...draft, category: '' }), { error: '请选择帖子分类。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, title: '  ' }), { error: '请输入有效的标题。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, title: '题'.repeat(41) }), { error: '标题须为 1–40 字。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, body: 'a'.repeat(1001) }), { error: '正文须为 1–1000 字。' })
  assert.deepEqual(validateReplyDraft('post', '回'.repeat(501)), { error: '回复须为 1–500 字。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, title: '👩‍💻'.repeat(41) }), { error: '标题须为 1–40 字。' })
  assert.ok('input' in validatePostDraft('draft', { ...draft, title: '👩‍💻'.repeat(40) }))
  assert.deepEqual(validateReplyDraft('post', '  👩‍💻 '), { input: { postId: 'post', body: '👩‍💻' } })
  assert.deepEqual(validatePostDraft(draft.draftId, { ...draft, title: `  ${draft.title}\n` }), { input: draft })
})

test('字数提示用实时计数，并在空内容和超长时补回 1–N 的上下限', () => {
  assert.equal(formatTextLimitHint('', textLimits.title), '0 / 40，限 1–40 字')
  assert.equal(formatTextLimitHint('   ', textLimits.title), '0 / 40，限 1–40 字', '只有空白等同于没写')
  assert.equal(formatTextLimitHint('网络波动', textLimits.title), '4 / 40')
  assert.equal(formatTextLimitHint('题'.repeat(40), textLimits.title), '40 / 40')
  assert.equal(formatTextLimitHint('题'.repeat(41), textLimits.title), '41 / 40，限 1–40 字')
})

test('标题计数按可见字素计算，宿主缺少字素分割能力时不猜测复合字素', async ({ mock }) => {
  assert.equal(countCommunityText('网络e\u0301👩‍💻'), 4)
  mock.property(Intl, 'Segmenter', undefined)
  const moduleUrl = new URL('../../src/features/community/text-draft.ts?without-segmenter', import.meta.url)
  const fallback = await import(moduleUrl.href) as typeof import('../../src/features/community/text-draft.ts')
  assert.equal(fallback.countCommunityText('网速Wi-Fi'), 7)
  assert.equal(fallback.countCommunityText('网络e\u0301👩‍💻'), undefined)
  assert.equal(fallback.formatTextLimitHint('网速Wi-Fi', textLimits.title), '7 / 40')
  // 宿主缺少字素分割能力时只能给区间，不能猜计数。
  assert.equal(fallback.formatTextLimitHint('网络e\u0301👩‍💻', textLimits.title), '限 1–40 字')
})

test('取消和失败保留原确认，登录成功后要由用户再确认，期间拦截并发操作', async () => {
  const f = fixture()
  const prompts: (string | undefined)[] = []
  const confirm = f.writer(state => prompts.push(state.prompt?.status))
  const otherPage = f.writer(() => {})
  const command = communityCommand('community.submitPost', draft)
  assert.deepEqual(f.requests, [])
  assert.equal(command.attempt, undefined)

  const cancelled = confirm.confirm(command)
  await Promise.resolve()
  assert.equal(prompts.at(-1), 'prompt')
  assert.equal((await confirm.confirm(command)).status, 'ignored')
  assert.equal((await otherPage.confirm(command)).status, 'failed')
  otherPage.cancelLogin()
  assert.equal(f.identity.getSnapshot().prompt?.action, 'publish-post')
  confirm.cancelLogin()
  assert.equal((await cancelled).status, 'cancelled')
  assert.equal(command.attempt, undefined)
  assert.deepEqual(f.requests, [])

  f.intercept(async (request, next) => {
    if (request.op === 'identity.open') {
      throw new Error('fixture login offline')
    }
    return next()
  })
  const waiting = confirm.confirm(command)
  await Promise.resolve()
  confirm.login()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(prompts.at(-1), 'failed')
  assert.equal(f.identity.getSnapshot().prompt?.error?.retryable, true)
  assert.equal(command.attempt, undefined)

  f.intercept(undefined)
  confirm.login()
  assert.equal((await waiting).status, 'confirm-again')
  assert.equal(command.attempt, undefined)
  assert.deepEqual(f.requests.map(request => request.op), ['identity.open', 'identity.open'])
  assert.equal((await confirm.confirm(command)).status, 'saved')
  assert.equal(f.snapshot().posts.size, 1)
  confirm.dispose()
  otherPage.dispose()
})

test('发帖、回复和删除遇到回包丢失时原样重放，服务器仅写入一次', async () => {
  const f = fixture()
  await openSession(f)
  const confirm = f.writer(() => {})
  const lost = new Set<string>()
  f.intercept(async (request, next) => {
    const response = await next()
    if (request.mutation && !lost.has(request.mutation.requestId)) {
      lost.add(request.mutation.requestId)
      throw new Error('fixture lost result after commit')
    }
    return response
  })
  async function replay<Op extends Parameters<typeof communityCommand>[0]>(command: ReturnType<typeof communityCommand<Op>>) {
    assert.equal((await confirm.confirm(command)).status, 'failed')
    assert.equal(command.attempt?.uncertain, true)
    f.advance(250)
    const outcome = await confirm.confirm(command)
    assert.ok(outcome.status === 'saved')
    assert.deepEqual(f.requests.at(-1), f.requests.at(-2))
    return outcome.data
  }

  const published = await replay(communityCommand('community.submitPost', draft))
  assert.equal(published.revision, 1)
  assert.equal(f.snapshot().posts.size, 1)
  assert.deepEqual(f.reviewCalls, ['postTitle', 'postBody'])
  const reply = await replay(communityCommand('community.createReply', { postId: published.postId, body: '也遇到了' }))
  assert.equal(reply.replyCount, 1)
  assert.equal(f.snapshot().replies.size, 1)

  const token = f.identity.currentCredential()?.sessionToken
  assert.equal((await f.reads.post({ postId: published.postId })).mine, undefined)
  assert.equal((await f.reads.post({ postId: published.postId }, token)).mine, true)
  assert.equal((await f.reads.replies({ postId: published.postId }, token)).items[0]?.mine, true)

  await replay(communityCommand('community.deleteReply', { replyId: reply.reply.replyId }))
  assert.equal((await f.reads.post({ postId: published.postId }, token)).replyCount, 0)
  assert.deepEqual((await f.reads.replies({ postId: published.postId }, token)).items, [])
  await replay(communityCommand('community.deletePost', { postId: published.postId, expectedRevision: published.revision }))
  await assert.rejects(f.reads.post({ postId: published.postId }), { code: 'NOT_FOUND' })
  confirm.dispose()
})

test('游客确认发送回复时才登录，返回后再次确认才发送原文', async () => {
  const f = fixture()
  await openSession(f)
  const published = await publishFixture(f)
  const { sessionToken } = f.identity.currentCredential()!
  f.identity.invalidateSession(sessionToken)
  f.setActor('b')
  const confirm = f.writer(() => {})
  const command = communityCommand('community.createReply', { postId: published.postId, body: '同样的情况' })
  const waiting = confirm.confirm(command)
  await Promise.resolve()
  assert.equal(f.identity.getSnapshot().prompt?.action, 'reply')
  confirm.login()
  assert.equal((await waiting).status, 'confirm-again')
  assert.equal(f.snapshot().replies.size, 0)
  const replied = await confirm.confirm(command)
  assert.ok(replied.status === 'saved')
  assert.equal(replied.data.reply.body, '同样的情况')
  assert.equal(f.snapshot().replies.size, 1)
  confirm.dispose()
})

test('审核失败区分问题字段和不可用，已确认未发布后仍能继续编辑或重试', async () => {
  let reviewBody: 'pass' | 'rejected' | 'unavailable' = 'rejected'
  const f = fixture({
    async reviewText(_actor, { kind }) {
      return kind === 'postTitle' ? 'pass' : reviewBody
    },
  })
  await openSession(f)
  const confirm = f.writer(() => {})
  const rejected = communityCommand('community.submitPost', draft)
  const outcome = await confirm.confirm(rejected)
  assert.ok(outcome.status === 'failed')
  assert.equal(outcome.error?.code, 'CONTENT_REJECTED')
  assert.match(outcome.message, /^正文未通过审核/)
  assert.equal(rejected.attempt?.uncertain, false)
  assert.deepEqual((await f.reads.list()).items, [])

  reviewBody = 'unavailable'
  const updated = { ...draft, draftId: 'edited-draft', body: '修改后的正文' }
  const unavailable = await confirm.confirm(communityCommand('community.submitPost', updated))
  assert.ok(unavailable.status === 'failed')
  assert.equal(unavailable.error?.code, 'REVIEW_UNAVAILABLE')
  assert.match(unavailable.message, /^正文暂时无法审核/)
  reviewBody = 'pass'
  const restored = await confirm.confirm(communityCommand('community.submitPost', { ...updated, draftId: 'review-retry-draft' }))
  assert.equal(restored.status, 'saved')
  assert.equal((await f.reads.list()).items[0]?.excerpt, updated.body)
  confirm.dispose()
})

test('过期或换号后旧本人态失效，失效请求仅可由原账号继续重放', async () => {
  const f = fixture()
  await openSession(f)
  const published = await publishFixture(f)
  const confirm = f.writer(() => {})
  const command = communityCommand('community.createReply', { postId: published.postId, body: '晚高峰回报' })
  const viewer = bindCommunityOwnership(f.identity, () => {})
  const token = viewer.token()
  assert.ok(viewer.matches(token))
  f.setActor('b')
  const expired = await confirm.confirm(command)
  assert.ok(expired.status === 'failed')
  assert.equal(expired.error?.code, 'AUTH_REQUIRED')
  assert.equal(f.identity.currentCredential(), null)
  assert.equal(viewer.matches(token), false)
  assert.equal((await f.reads.post({ postId: published.postId })).mine, undefined)

  const login = confirm.confirm(command)
  await Promise.resolve()
  confirm.login()
  assert.equal((await login).status, 'confirm-again')
  assert.ok(viewer.matches(viewer.token()))
  assert.equal(viewer.matches(token), false)
  assert.equal((await f.reads.post({ postId: published.postId }, f.identity.currentCredential()?.sessionToken)).mine, undefined)
  const before = f.requests.length
  const changed = await confirm.confirm(command)
  assert.ok(changed.status === 'failed')
  assert.match(changed.message, /最初提交/)
  const deletePost = communityCommand('community.deletePost', { postId: published.postId, expectedRevision: published.revision })
  assert.equal((await confirm.confirm(deletePost, () => '暂时无法确认内容归属')).status, 'failed')
  assert.equal(f.requests.length, before)
  const forbidden = await confirm.confirm(deletePost)
  assert.ok(forbidden.status === 'failed')
  assert.equal(forbidden.error?.code, 'NOT_FOUND')
  assert.equal(f.snapshot().posts.size, 1)
  f.advance(7 * dayMs)
  assert.equal(f.identity.currentCredential(), null)
  assert.equal(viewer.token(), undefined)
  viewer.dispose()
  confirm.dispose()
})

test('页面卸载后忽略迟到响应，旧令牌的失败不会清除新登录', async () => {
  const f = fixture()
  await openSession(f)
  const confirm = f.writer(() => {})
  const command = communityCommand('community.submitPost', draft)
  let deliver: (() => void) | undefined
  let called: (() => void) | undefined
  const inFlight = new Promise<void>((resolve) => {
    called = resolve
  })
  f.intercept(async (request, next) => {
    if (request.op === 'community.submitPost') {
      called?.()
      await new Promise<void>((resolve) => {
        deliver = resolve
      })
    }
    return next()
  })
  const pending = confirm.confirm(command)
  await inFlight
  const oldToken = f.identity.currentCredential()?.sessionToken
  assert.ok(oldToken)
  confirm.dispose()
  f.identity.invalidateSession(oldToken)
  f.setActor('b')
  await openSession(f)
  const newCredential = f.identity.currentCredential()
  deliver?.()
  assert.equal((await pending).status, 'ignored')
  assert.deepEqual(f.identity.currentCredential(), newCredential)
})

test('超过幂等窗口后不重开号，回复数量保持不变', async () => {
  const f = fixture()
  await openSession(f)
  const published = await publishFixture(f)
  const confirm = f.writer(() => {})
  const command = communityCommand('community.createReply', { postId: published.postId, body: '回包丢失的回复' })
  f.intercept(async (request, next) => {
    const response = await next()
    if (request.op === 'community.createReply') {
      throw new Error('fixture lost result')
    }
    return response
  })
  assert.equal((await confirm.confirm(command)).status, 'failed')
  f.advance(7 * dayMs)
  f.intercept(undefined)
  await openSession(f)
  const expired = await confirm.confirm(command)
  assert.ok(expired.status === 'failed')
  assert.equal(expired.error?.code, 'REQUEST_EXPIRED')
  assert.equal(command.attempt?.uncertain, true)
  const replies = f.requests.filter(request => request.op === 'community.createReply')
  assert.deepEqual(replies[0]?.mutation, replies[1]?.mutation)
  assert.equal(f.snapshot().replies.size, 1)
  confirm.dispose()
})
