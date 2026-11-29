import type { CloudRequestV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 与作者提交和云端路由契约共用 Node 运行器。
import { test } from 'node:test'
import { createCloudbaseBusinessHandler } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import { createCommunityAuthorClient } from '../../src/features/community-author/client.ts'
import { createAuthorDraft, createAuthorDrafts, createAuthorDraftSubmission, describeDraftTopicIssue } from '../../src/features/community-author/draft.ts'
import { addDraftTopic, removeDraftTopic, setPrimaryDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { createCommunityTopicClient } from '../../src/features/community-hashtags/public-client.ts'
import { createCommunityClient } from '../../src/features/community/index.ts'
import { createCommunityWriter } from '../../src/features/community/write.ts'
import { createIdentityClient } from '../../src/features/identity/index.ts'
import { createWechatCloud } from '../../src/platform/wechat/cloud.ts'
import { appId, cloudbaseFixture, environmentId, secret } from '../cloud-community-route/cloudbase-fixture.ts'

function fixture() {
  const sdk = cloudbaseFixture()
  const handler = createCloudbaseBusinessHandler(sdk.cloud, {
    PRECISION_WX_APPID: appId,
    CLOUDBASE_ENV: environmentId,
    IDENTITY_HASH_KEY: Buffer.alloc(32, 1).toString('base64url'),
    CURSOR_SIGNING_KEY: Buffer.alloc(32, 2).toString('base64url'),
    WX_APP_SECRET: secret,
  }, {
    now: sdk.now,
    async fetch(input, options) {
      if (new URL(String(input)).pathname === '/cgi-bin/stable_token') {
        return Response.json({ access_token: 'mock-token', expires_in: 7200 })
      }
      const { content } = JSON.parse(String(options?.body))
      return Response.json({ errcode: 0, result: { suggest: content === '失败话题' ? 'risky' : 'pass' } })
    },
  })
  const requests: CloudRequestV1[] = []
  let lostWrite: 'before' | 'after' | undefined
  const cloud = createWechatCloud({ enabled: true, env: environmentId }, {
    cloud: {
      init() {},
      async callFunction({ data }) {
        const request = data.precisionBusinessRequest
        requests.push(structuredClone(request))
        const failure = request.op === 'community.submitPost' ? lostWrite : undefined
        if (failure) {
          lostWrite = undefined
        }
        if (failure === 'before') {
          throw new Error('写请求未达')
        }
        const result = await handler(data)
        if (failure === 'after') {
          throw new Error('写回包丢失')
        }
        return { result }
      },
    },
  })
  const identity = createIdentityClient(cloud, sdk.now)
  const author = createCommunityAuthorClient({ call: cloud.call, identity })
  const community = createCommunityClient(cloud.call)
  const publicTopics = createCommunityTopicClient(cloud.call)
  const drafts = createAuthorDrafts()
  const confirmation = createCommunityWriter(identity, cloud.call, sdk.now)(() => {})
  const submission = createAuthorDraftSubmission({ identity, author, confirmation, retain: drafts.retain, now: sdk.now })

  function draft(id: string) {
    const draft = createAuthorDraft(id)
    Object.assign(draft.text, { category: 'networkExperience', title: '网络记录', body: '晚高峰测速' })
    return draft
  }

  return {
    draft,
    community,
    drafts,
    identity,
    confirmation,
    publicTopics,
    submit: submission.submit,
    writes: () => requests.filter(request => request.op === 'community.submitPost'),
    operations: () => requests.filter(request => request.op.startsWith('community.')).map(request => request.op),
    nextWriteDrops: (phase: typeof lostWrite) => { lostWrite = phase },
  }
}

test('登录后再确认，现有话题与新话题随有序原请求重传并公开', async () => {
  const f = fixture()
  const seed = f.draft('existing-topic')
  seed.topics = addDraftTopic([], { name: '晚高峰掉速' }).topics
  const login = f.submit(seed)
  await Promise.resolve()
  assert.equal(f.identity.getSnapshot().prompt?.action, 'publish-post')
  f.confirmation.login()
  assert.equal(await login, '')
  assert.equal(f.writes().length, 0)
  assert.equal(seed.topics[0].displayName, '晚高峰掉速')
  assert.equal(await f.submit(seed), '')

  const { items } = await f.publicTopics.topicSearch({ query: '晚高峰掉速' })
  const [existing] = items
  assert.ok(existing)
  const draft = f.draft('with-topics')
  draft.topics = addDraftTopic([], { name: '光猫桥接' }).topics
  draft.topics = addDraftTopic(draft.topics, existing).topics
  draft.topics = setPrimaryDraftTopic(draft.topics, 1)
  f.nextWriteDrops('before')

  assert.match(await f.submit(draft), /暂时无法确认/)
  const frozen = f.writes().at(-1)
  assert.deepEqual(frozen?.input, {
    draftId: draft.draftId,
    category: 'networkExperience',
    title: '网络记录',
    body: '晚高峰测速',
    imageIds: [],
    topics: [{ topicId: existing.topicId }, { name: '光猫桥接' }],
  })
  draft.topics = []
  assert.equal(await f.submit(draft), '')
  assert.deepEqual(f.writes().at(-1), frozen)
  assert.deepEqual(f.operations().slice(-4), ['community.submitPost', 'community.draftStatus', 'community.draftStatus', 'community.submitPost'])
  const page = await f.publicTopics.topicPosts({ topicId: existing.topicId })
  const published = page.items.find(post => post.postId === draft.post?.postId)
  assert.deepEqual(published?.topics.map(topic => topic.name), ['晚高峰掉速', '光猫桥接'])
  assert.ok(draft.post)
  const detail = await f.community.post({ postId: draft.post.postId })
  assert.deepEqual(detail.topics.map(topic => topic.name), ['晚高峰掉速', '光猫桥接'])
})

test('审核回包丢失后从同一账号的原版本找回话题错误，移除后修订', async () => {
  const f = fixture()
  const login = f.identity.ensureSession('publish-post')
  await Promise.resolve()
  await f.identity.login()
  assert.equal((await login).status, 'confirm-again')

  const draft = f.draft('rejected-topic')
  draft.topics = addDraftTopic(addDraftTopic([], { name: '失败话题' }).topics, { name: '光猫桥接' }).topics
  f.nextWriteDrops('after')
  assert.match(await f.submit(draft), /未通过审核/)
  assert.equal(draft.post?.state, 'rejected')
  assert.deepEqual(f.operations(), ['community.submitPost', 'community.draftStatus', 'community.myPost'])
  assert.match(describeDraftTopicIssue(draft, draft.topics[0]), /名称未通过/)
  assert.equal(describeDraftTopicIssue(draft, draft.topics[1]), '')

  const post = draft.post
  assert.ok(post)
  assert.equal(f.drafts.forPost(draft.owner, post.postId, post.revision), draft)
  assert.equal(f.drafts.forPost('另一个账号', post.postId, post.revision), undefined)
  draft.topics = setPrimaryDraftTopic(draft.topics, 1)
  assert.match(describeDraftTopicIssue(draft, draft.topics[1]), /名称未通过/)
  assert.match(await f.submit(draft), /请先修改/)
  draft.topics = removeDraftTopic(draft.topics, 1)
  assert.equal(await f.submit(draft), '')
  assert.equal(draft.post?.revision, 2)
  assert.deepEqual(f.writes()[1].input, {
    ...f.writes()[0].input,
    postId: post.postId,
    expectedRevision: post.revision,
    topics: [{ name: '光猫桥接' }],
  })
})
