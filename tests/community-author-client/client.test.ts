import type { CloudRequestV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与作者服务契约测试共用 Node 内置运行器。
import { test } from 'node:test'
import { createBusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import { AuthorServiceUnavailable, createCommunityAuthorClient } from '../../src/features/community-author/client.ts'
import { authorAccount, createAuthorDraft, createAuthorDrafts, createAuthorDraftSubmission, prepareAuthorDraft } from '../../src/features/community-author/draft.ts'
import { addDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { createCommunityWriter } from '../../src/features/community/write.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { accountA, accountB, authorFixture } from '../community-author/fixture.ts'

function fixture() {
  const server = authorFixture()
  const requests: CloudRequestV1[] = []
  let actor = accountA
  let acceptAuthorReads = true
  let intercept: ((request: CloudRequestV1, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const handler = createBusinessHandler({
    identity: server.identity,
    community: server.community,
    appId: accountA.appId,
    environmentId: accountA.environmentId,
    readWechatContext: () => ({ APPID: actor.appId, ENV: actor.environmentId, OPENID: actor.openId, SOURCE: 'wx_client' }),
    now: server.now,
  })
  const cloud = createWechatCloud({ enabled: true, env: accountA.environmentId }, {
    cloud: {
      init({ env }) { assert.equal(env, accountA.environmentId) },
      async callFunction({ data, name }) {
        assert.equal(name, 'precision_business')
        requests.push(structuredClone(data))
        const next = async () => ({
          result: acceptAuthorReads && ['community.mine', 'community.myPost', 'community.draftStatus'].includes(data.op)
            ? { ...await server.call(data, actor), requestId: 'author-read', serverTimeMs: server.now() }
            : await handler(data),
        })
        return intercept ? intercept(data, next) : next()
      },
    },
  })
  const identity = createIdentityClient(cloud, server.now)
  const author = createCommunityAuthorClient({ call: cloud.call, identity })
  const drafts = createAuthorDrafts()
  let sequence = 0
  const confirmation = createCommunityWriter(identity, cloud.call, server.now, () => `confirm-${++sequence}`)(() => {})
  const writer = createAuthorDraftSubmission({ identity, author, confirmation, retain: drafts.retain, now: server.now })
  const draft = createAuthorDraft('original-draft')
  Object.assign(draft.text, { category: 'networkExperience', title: '  网络记录 ', body: ' 晚高峰测速 ' })

  async function switchAccount(next: typeof accountA) {
    const existing = identity.currentCredential()
    if (existing) {
      identity.invalidateSession(existing.sessionToken)
    }
    actor = next
    const operation = identity.ensureSession('publish-post')
    await Promise.resolve()
    await identity.login()
    assert.equal((await operation).status, 'confirm-again')
    return identity.currentCredential()!.sessionToken
  }

  return {
    ...server,
    author,
    draft,
    drafts,
    identity,
    confirmation,
    requests,
    switchAccount,
    submit: () => writer.submit(draft),
    disableAuthorReads: () => { acceptAuthorReads = false },
    intercept(value: typeof intercept) { intercept = value },
    operations: () => requests.map(request => request.op).filter(op => op.startsWith('community.')),
    writes: () => requests.filter(request => request.op === 'community.submitPost'),
  }
}

test('确认前不发写请求，登录后回到同一草稿并再次确认才发完整文字负载', async () => {
  const f = fixture()
  assert.ok('input' in prepareAuthorDraft(f.draft))
  assert.deepEqual(f.requests, [])
  const pending = f.submit()
  await Promise.resolve()
  assert.equal(f.identity.getSnapshot().prompt?.action, 'publish-post')
  f.confirmation.login()
  await pending
  assert.deepEqual(f.operations(), [])
  assert.equal(f.draft.text.title, '  网络记录 ')
  assert.equal(await f.submit(), '')
  const [write] = f.writes()
  assert.deepEqual(write, {
    v: 1,
    op: 'community.submitPost',
    sessionToken: f.identity.currentCredential()!.sessionToken,
    mutation: { requestId: 'confirm-1', startedAtMs: f.now() },
    input: { draftId: f.draft.draftId, category: 'networkExperience', title: '网络记录', body: '晚高峰测速', imageIds: [], topics: [] },
  })
  assert.equal(f.draft.post?.state, 'published')
  assert.equal(f.draft.post.revision, 1)
})

test('旧部署拒绝非空话题时保留草稿，不会静默剥离话题并发布', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.draft.topics = addDraftTopic([], { name: '晚高峰掉速' }).topics
  assert.match(await f.submit(), /暂未开放话题发布/)
  assert.deepEqual(f.operations(), ['community.submitPost'])
  assert.deepEqual(f.writes()[0].input, { draftId: f.draft.draftId, category: 'networkExperience', title: '网络记录', body: '晚高峰测速', imageIds: [], topics: [{ name: '晚高峰掉速' }] })
  assert.equal(f.draft.topics.length, 1)
  assert.equal(f.draft.attempt, undefined)

  f.draft.topics = []
  assert.equal(await f.submit(), '')
  assert.deepEqual(f.writes()[1].input, { ...f.writes()[0].input, topics: [] })
  assert.notEqual(f.writes()[1].mutation?.requestId, f.writes()[0].mutation?.requestId)
})

test('已写入但回包丢失时从同一草稿恢复状态，无需再写', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.intercept(async (request, next) => {
    const response = await next()
    if (request.op === 'community.submitPost') {
      throw new Error('提交后丢失回包')
    }
    return response
  })
  assert.equal(await f.submit(), '')
  assert.deepEqual(f.operations(), ['community.submitPost', 'community.draftStatus'])
  assert.deepEqual(f.requests.at(-1)?.input, { draftId: f.draft.draftId })
  assert.equal(f.draft.post?.state, 'published')
  assert.equal(f.draft.attempt, undefined)
  assert.deepEqual(f.reviewCalls, ['postTitle', 'postBody'])
})

test('首次请求未达时再次确认先查询，随后沿用同一请求号、时间和载荷', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.intercept(async (request, next) => {
    if (request.op === 'community.submitPost' && f.writes().length === 1) {
      throw new Error('发送失败')
    }
    return next()
  })
  assert.match(await f.submit(), /暂时无法确认/)
  assert.ok(f.draft.attempt)
  assert.deepEqual(f.operations(), ['community.submitPost', 'community.draftStatus'])
  f.advance(60_000)
  assert.equal(await f.submit(), '')
  assert.deepEqual(f.operations(), ['community.submitPost', 'community.draftStatus', 'community.draftStatus', 'community.submitPost'])
  assert.deepEqual(f.writes()[0], f.writes()[1])
  assert.equal(f.draft.post?.revision, 1)
})

test('原请求过期且查询无记录时仍保留草稿键，下一次确认才生成新请求', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.intercept(async (request, next) => {
    if (request.op === 'community.submitPost') {
      throw new Error('断线')
    }
    return next()
  })
  await f.submit()
  f.advance(7 * 24 * 60 * 60 * 1000)
  await f.switchAccount(accountA)
  f.intercept(undefined)
  assert.match(await f.submit(), /原请求已过期/)
  assert.equal(f.writes().length, 1)
  assert.equal(f.draft.attempt, undefined)
  assert.equal(await f.submit(), '')
  const [expired, fresh] = f.writes()
  assert.deepEqual(fresh.input, expired.input)
  assert.notEqual(fresh.mutation?.requestId, expired.mutation?.requestId)
})

test('收据版本与请求不符时保留草稿，并以草稿状态查到的版本为准', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.intercept(async (request, next) => {
    if (request.op === 'community.submitPost') {
      return {
        result: {
          ok: true,
          requestId: 'unexpected-receipt',
          serverTimeMs: f.now(),
          data: { postId: 'wrong-post', state: 'published', revision: 8, submittedAtMs: f.now(), publishedAtMs: f.now() },
        },
      }
    }
    return next()
  })
  assert.match(await f.submit(), /草稿已保留/)
  assert.equal(f.draft.post, undefined)
  assert.ok(f.draft.attempt)
  assert.deepEqual(f.operations(), ['community.submitPost', 'community.draftStatus'])
  f.intercept(undefined)
  assert.equal(await f.submit(), '')
  assert.equal(f.draft.post?.revision, 1)
})

test('驳回、审核暂不可用、提交成功占用同一帖子和草稿键，每次确认使用当前修订', async () => {
  const f = fixture()
  const token = await f.switchAccount(accountA)
  f.verdict.title = 'rejected'
  assert.match(await f.submit(), /未通过/)
  const rejected = f.draft.post!
  assert.equal(rejected.state, 'rejected')
  assert.equal(rejected.revision, 1)
  assert.equal(f.drafts.forPost(authorAccount(f.identity), rejected.postId, 1), f.draft)
  assert.equal(f.drafts.forPost('another-author', rejected.postId, 1), undefined)
  assert.match(await f.submit(), /请先修改/)
  assert.equal(f.writes().length, 1)

  f.draft.text.title = '换一个标题'
  f.verdict.title = 'unavailable'
  assert.match(await f.submit(), /暂时无法审核|审核暂不可用/)
  assert.equal(f.draft.post?.state, 'reviewUnavailable')
  f.verdict.title = 'pass'
  assert.equal(await f.submit(), '')
  assert.equal(f.draft.post?.state, 'published')
  assert.deepEqual(f.operations(), ['community.submitPost', 'community.draftStatus', 'community.submitPost', 'community.draftStatus', 'community.submitPost'])
  const writes = f.writes()
  assert.deepEqual(writes.map(write => write.input.draftId), [f.draft.draftId, f.draft.draftId, f.draft.draftId])
  assert.deepEqual(writes.map(write => write.input.postId), [undefined, rejected.postId, rejected.postId])
  assert.deepEqual(writes.map(write => write.input.expectedRevision), [undefined, 1, 2])
  assert.deepEqual(writes.map(write => write.mutation?.requestId), ['confirm-1', 'confirm-2', 'confirm-3'])
  const page = await f.author.mine({}, token)
  assert.deepEqual(page.items.map(item => [item.postId, item.revision]), [[rejected.postId, 3]])
})

test('再次核验账号时服务异常，已确认的失败稿和版本可继续保留', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.verdict.title = 'unavailable'
  await f.submit()
  const post = f.draft.post
  f.intercept(async (request, next) => {
    if (request.op === 'identity.session') {
      throw new Error('身份核验离线')
    }
    return next()
  })
  assert.match(await f.submit(), /无法核验微信账号/)
  assert.equal(f.writes().length, 1)
  assert.equal(f.draft.post, post)
})

test('修订回包和查询都失败时保留原请求，换号后不查询、不重传，原账号可续查', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.verdict.title = 'unavailable'
  await f.submit()
  f.verdict.title = 'pass'
  f.intercept(async (request, next) => {
    if (request.op === 'community.draftStatus') {
      throw new Error('状态接口暂不可用')
    }
    const response = await next()
    if (request.op === 'community.submitPost') {
      throw new Error('修订已保存但回包丢失')
    }
    return response
  })
  assert.match(await f.submit(), /草稿已保留/)
  const attempt = f.draft.attempt
  assert.ok(attempt)
  await f.switchAccount(accountB)
  const prior = f.operations()
  assert.match(await f.submit(), /最初提交/)
  assert.deepEqual(f.operations(), prior)
  assert.equal(f.draft.attempt, attempt)
  assert.equal(f.draft.text.body, ' 晚高峰测速 ')

  f.intercept(undefined)
  await f.switchAccount(accountA)
  assert.equal(await f.submit(), '')
  assert.equal(f.draft.post?.revision, 2)
  assert.equal(f.writes().length, 2)
})

test('旧服务未开放作者读取时保留审核失败草稿，不重传已知失败', async () => {
  const f = fixture()
  const token = await f.switchAccount(accountA)
  f.disableAuthorReads()
  f.verdict.title = 'unavailable'
  assert.match(await f.submit(), /作者服务暂未开放/)
  assert.ok(f.draft.attempt)
  assert.match(await f.submit(), /作者服务暂未开放/)
  await assert.rejects(f.author.mine({}, token), AuthorServiceUnavailable)
  assert.equal(f.writes().length, 1)
  assert.equal(f.draft.text.title, '  网络记录 ')
})

test('下架拒绝正文等扩展字段，作者读取丢弃已换号的响应', async () => {
  const f = fixture()
  const { actor } = await f.login()
  const token = await f.switchAccount(accountA)
  f.seed('down', actor.userId, { state: 'takenDown', title: '已下架的帖子', body: '禁止回传的内容' })
  assert.deepEqual(Object.keys(await f.author.myPost('down', token)).sort(), ['postId', 'revision', 'state', 'submittedAtMs', 'title'])
  f.intercept(async (request, next) => request.op === 'community.myPost'
    ? {
        result: {
          ok: true,
          data: { postId: 'down', state: 'takenDown', revision: 1, submittedAtMs: f.now(), title: '帖子', body: '私有字段' },
          serverTimeMs: f.now(),
          requestId: 'invalid-read',
        },
      }
    : next())
  await assert.rejects(f.author.myPost('down', token), { reason: 'invalid-response' })

  const { promise: waiting, resolve: unblock } = Promise.withResolvers<void>()
  f.intercept(async (request, next) => {
    const response = await next()
    if (request.op === 'community.mine') {
      await waiting
    }
    return response
  })
  const read = f.author.mine({}, token)
  await f.switchAccount(accountB)
  unblock()
  await assert.rejects(read, { code: 'AUTH_REQUIRED' })
  await assert.rejects(f.author.myPost('down', f.identity.currentCredential()!.sessionToken), { code: 'NOT_FOUND' })
})
