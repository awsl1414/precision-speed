import type { CloudRequestV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与作者服务契约测试共用 Node 内置运行器。
import { test } from 'node:test'
import { createBusinessHandler } from '../../server/adapters/cloudbase/business/index.ts'
import { AuthorServiceUnavailable, createCommunityAuthorClient } from '../../src/features/community-author/client.ts'
import { authorAccount, createAuthorDraft, createAuthorDrafts, createAuthorDraftSubmission, prepareAuthorDraft } from '../../src/features/community-author/draft.ts'
import { listScoreAttachments, presentScoreAttachment } from '../../src/features/community-author/score-attachment.ts'
import { addDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { createCommunityWriter } from '../../src/features/community/write.ts'
import { createSpeedHistory } from '../../src/features/history/index.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { accountA, accountB, authorFixture } from '../community-author/fixture.ts'
import { catalog, historyRecord, NOW, scoreReport } from '../ranking-client/fixture.ts'

const scoreAttachment = { report: scoreReport(), nodeLabel: '登记测速节点' }
const replacement = { report: scoreReport({ id: 'AAAAAAAAAAAAAAAAAAAAAA', downloadMbps: 50 }), nodeLabel: '登记测速节点' }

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
        const request = data.precisionBusinessRequest
        requests.push(structuredClone(request))
        const next = async () => ({
          result: acceptAuthorReads && ['community.mine', 'community.myPost', 'community.draftStatus'].includes(request.op)
            ? { ...await server.call(request, actor), requestId: 'author-read', serverTimeMs: server.now() }
            : await handler(data),
        })
        return intercept ? intercept(request, next) : next()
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

test('服务端拒绝非空话题时保留草稿，不会静默剥离话题并发布', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.draft.topics = addDraftTopic([], { name: '晚高峰掉速' }).topics
  assert.match(await f.submit(), /请检查话题的填写内容/)
  assert.deepEqual(f.operations(), ['community.submitPost'])
  assert.deepEqual(f.writes()[0].input, { draftId: f.draft.draftId, category: 'networkExperience', title: '网络记录', body: '晚高峰测速', imageIds: [], topics: [{ name: '晚高峰掉速' }] })
  assert.equal(f.draft.topics.length, 1)
  assert.equal(f.draft.attempt, undefined)

  f.draft.topics = []
  assert.equal(await f.submit(), '')
  assert.deepEqual(f.writes()[1].input, { ...f.writes()[0].input, topics: [] })
  assert.notEqual(f.writes()[1].mutation?.requestId, f.writes()[0].mutation?.requestId)
})

test('只列可接收的本机成功记录，按历史顺序保留过排行期限的成绩', () => {
  const old = historyRecord({ id: 'AAAAAAAAAAAAAAAAAAAAAA', completedAt: NOW - 8 * 86_400_000, downloadMbps: 80 })
  const records = [
    old,
    historyRecord({ id: 'AAAAAAAAAAAAAAAAAAAAAQ', completedAt: NOW + 1 }),
    historyRecord({ id: 'AAAAAAAAAAAAAAAAAAAAAg', nodeId: undefined }),
    historyRecord({ id: 'AAAAAAAAAAAAAAAAAAAAAw', methodId: 'retired' }),
    historyRecord({ id: 'AAAAAAAAAAAAAAAAAAAABA', networkType: '4g' }),
    historyRecord({ id: 'AAAAAAAAAAAAAAAAAAAABQ', uploadMbps: 1e4 }),
    historyRecord({ id: 'local-round-id' }),
    historyRecord(),
  ]
  const history = createSpeedHistory({ read: () => records, write: () => assert.fail('选择时只读取本机历史') })
  const registration = {
    getCombination(pair: Parameters<typeof catalog.getCombination>[0]) {
      const combination = catalog.getCombination(pair)
      return combination && { ...combination, nodeLabel: scoreAttachment.nodeLabel }
    },
  }
  assert.deepEqual(listScoreAttachments(history, { getCombination: () => undefined }, NOW), { status: 'ready', value: [] })
  const retired = {
    getCombination(pair: Parameters<typeof catalog.getCombination>[0]) {
      const combination = registration.getCombination(pair)
      return combination && { ...combination, acceptsReports: false }
    },
  }
  assert.deepEqual(listScoreAttachments(history, retired, NOW), {
    status: 'ready',
    value: [],
  })
  const candidates = listScoreAttachments(history, registration, NOW)
  assert.equal(candidates.status, 'ready')
  assert.deepEqual(candidates.value.map(({ report }) => report.roundId), [scoreAttachment.report.roundId, old.id])
  assert.deepEqual(candidates.value[0], scoreAttachment)
  const rendered = presentScoreAttachment(candidates.value[1], 'MB/s')
  assert.equal(rendered.nodeLabel, scoreAttachment.nodeLabel)
  assert.equal(rendered.network, 'Wi-Fi')
  assert.equal(rendered.metrics.download.value, '10 MB/s')
  assert.equal(rendered.metrics.latency.ariaLabel, '延迟 22 ms')
  // T29 T1：日期与时间之间用空格，`·` 只用于分隔后面的附加字段。
  assert.match(rendered.completedAt, /月.*日 \d{2}:\d{2}$/)
  assert.deepEqual(listScoreAttachments({ list: () => ({ status: 'read-failed' }) }, registration, NOW), { status: 'read-failed' })
})

test('切到测速后可从发帖恢复同一份草稿，并保护由其他账号提交过的草稿', () => {
  const drafts = createAuthorDrafts()
  const draft = createAuthorDraft('paused-for-speed')
  draft.owner = 'original-account'
  draft.text.title = '继续填写'
  draft.scoreAttachment = scoreAttachment
  draft.topics = addDraftTopic([], { name: '晚高峰' }).topics
  drafts.pauseForSpeed(draft)
  assert.equal(drafts.takeSpeedDraft(undefined), undefined)
  assert.equal(drafts.takeSpeedDraft('another-account'), undefined)
  assert.equal(drafts.takeSpeedDraft('original-account'), draft)
  assert.equal(drafts.takeSpeedDraft('original-account'), undefined)
  draft.owner = undefined
  const rollback = drafts.pauseForSpeed(draft)
  rollback()
  assert.equal(drafts.takeSpeedDraft(undefined), undefined)
})

test('现有云业务明确拒绝测速记录并保留草稿，只有手动移除和再次确认才按文字发布', async () => {
  const f = fixture()
  f.draft.scoreAttachment = scoreAttachment
  await f.switchAccount(accountA)
  // 部署未启用附件时旧云以 `unsupported` 拒绝：这是能力没交付，不是用户填错。
  assert.match(await f.submit(), /随帖附带测速记录的能力尚未实现/)
  assert.match(f.draft.scoreIssue!, /移除测速记录/)
  assert.equal(f.draft.scoreAttachment, scoreAttachment)
  assert.equal(f.draft.post, undefined)
  assert.equal(f.draft.attempt, undefined)
  assert.equal(f.writes().length, 1)
  assert.deepEqual(f.writes()[0].input, {
    draftId: f.draft.draftId,
    category: 'networkExperience',
    title: '网络记录',
    body: '晚高峰测速',
    topics: [],
    imageIds: [],
    scoreReport: scoreAttachment.report,
  })

  f.draft.scoreAttachment = undefined
  assert.equal(await f.submit(), '')
  assert.ok(!Object.hasOwn(f.writes()[1].input as object, 'scoreReport'))
  assert.notEqual(f.writes()[1].mutation?.requestId, f.writes()[0].mutation?.requestId)
  assert.equal(f.draft.scoreIssue, undefined)
})

test('云端标明无效字段或轮次冲突时将错误定位到附件，允许下一次确认使用替换记录', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.draft.scoreAttachment = scoreAttachment
  f.draft.topics = addDraftTopic([], { name: '晚高峰' }).topics
  f.intercept(async (request, next) => {
    if (request.op !== 'community.submitPost') {
      return next()
    }
    const mode = f.writes().length
    const error = mode === 1
      ? { code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'scoreReport.finishedAtMs', reason: 'invalid_finished_at' }] }
      : { code: 'INVALID_SCORE', retryable: false, issues: [{ field: 'scoreReport', reason: 'round_conflict' }] }
    return { result: {
      requestId: 'receipt-score',
      serverTimeMs: f.now(),
      ...(mode < 3
        ? { ok: false, error }
        : {
            ok: true,
            data: { postId: 'with-attachment', revision: 1, state: 'published', submittedAtMs: f.now(), publishedAtMs: f.now() },
          }),
    } }
  })
  for (let i = 0; i < 2; i++) {
    assert.match(await f.submit(), /这条测速记录无法使用/)
    assert.match(f.draft.scoreIssue!, /更换或移除/)
    assert.equal(f.draft.attempt, undefined)
    assert.equal(f.draft.scoreAttachment, scoreAttachment)
  }
  f.draft.scoreAttachment = replacement
  assert.equal(await f.submit(), '')
  assert.equal(f.writes().length, 3)
  assert.deepEqual(f.writes()[2].input, {
    ...(f.writes()[0].input as object),
    scoreReport: replacement.report,
  })
  assert.equal(f.draft.scoreIssue, undefined)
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

test('带附件写入丢失回包时，作者详情核对成功快照后才结束确认', async () => {
  const f = fixture()
  await f.switchAccount(accountA)
  f.draft.scoreAttachment = scoreAttachment
  const post = { postId: 'attachment-post', revision: 1, state: 'published', submittedAtMs: f.now(), publishedAtMs: f.now() }
  const { downloadBps, uploadBps, latencyMs, networkType } = scoreAttachment.report
  let attachment: object = { nodeLabel: '登记测速节点', source: 'userShared', downloadBps: downloadBps + 1, uploadBps, latencyMs, networkType }
  f.intercept(async (request, next) => {
    if (request.op === 'community.submitPost') {
      throw new Error('提交后丢失回包')
    }
    const wrap = (data: unknown) => ({ result: { ok: true, requestId: 'score-read', serverTimeMs: f.now(), data } })
    if (request.op === 'community.draftStatus') {
      return wrap({ post })
    }
    if (request.op === 'community.myPost') {
      return wrap({ ...post, title: '网络记录', body: '晚高峰测速', category: 'networkExperience', imageCount: 0, imageIds: [], topics: [], attachment })
    }
    return next()
  })

  assert.match(await f.submit(), /暂时无法确认提交结果/)
  assert.equal(f.draft.attempt?.outcome, 'uncertain')
  assert.equal(f.draft.post, undefined)
  attachment = { ...attachment, downloadBps }
  assert.equal(await f.submit(), '')
  assert.equal(f.draft.post?.state, 'published')
  assert.equal(f.writes().length, 1)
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

test('旧服务不具备作者读取能力时保留审核失败草稿，不重传已知失败', async () => {
  const f = fixture()
  const token = await f.switchAccount(accountA)
  f.disableAuthorReads()
  f.verdict.title = 'unavailable'
  assert.match(await f.submit(), /作者服务暂不可用/)
  assert.ok(f.draft.attempt)
  assert.match(await f.submit(), /作者服务暂不可用/)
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
