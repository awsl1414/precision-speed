import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import process from 'node:process'
import { createCloudbaseBusinessHandler } from '../../server/adapters/cloudbase/business/cloudbase.ts'
import { cloudbaseMediaRunner, nodeCloudbaseMediaCollections } from '../../server/adapters/cloudbase/business/media-database.ts'
import { storageKey } from '../../server/adapters/cloudbase/business/media-records.ts'
import { createCloudbaseMediaStore } from '../../server/adapters/cloudbase/business/media-store.ts'
import { createCloudbaseImageReviewStore } from '../../server/adapters/cloudbase/media-maintenance/index.ts'
import { imageReviewTraceKey, imageReviewWorkId } from '../../server/modules/community-media-review/index.ts'
import { consumeInbox } from '../../server/modules/community-media-review/progress.ts'
import { createImageReviewWork } from '../../server/modules/community-media-review/work.ts'
import { createBindings } from '../../server/modules/community-media/bindings.ts'
import { createGrants } from '../../server/modules/community-media/grants.ts'
import { communityDraftPostId } from '../../server/modules/community/index.ts'
import { hashIdentitySessionToken } from '../../server/modules/identity/index.ts'
import { createScoreCatalog, scoreKeyFor } from '../../server/modules/ranking/index.ts'
import { scoreReportDigest } from '../../server/modules/ranking/score.ts'

const unavailable = { code: 'UNAVAILABLE', retryable: true }
const missing = { code: 'NOT_FOUND', retryable: false }
const conflict = { code: 'CONFLICT', retryable: false }
const authRequired = { code: 'AUTH_REQUIRED', retryable: false }
const forbidden = { code: 'FORBIDDEN', retryable: false }
const badReport = reason => ({ code: 'INVALID_SCORE', retryable: false, issues: [{ field: 'scoreReport', reason }] })
const submit = 'community.submitPost'
const imageGrant = 'community.imageGrant'
const textDraft = { category: 'networkExperience', title: '富媒体测试', body: '富媒体正文', imageIds: [], topics: [] }
const dayMs = 86_400_000

export async function smokeRichCommunity({
  require,
  scope,
  call,
  fail,
  event,
  documents,
  now,
  advance,
  setMain,
  invoke,
  reload,
  setReview,
  failReceipt,
  loseReceiptResponseAfterReview,
  initialOpenId,
  role,
  cosObjects,
}) {
  const otherOpenId = 'fixture-rich-other-user'
  const login = async (openId) => {
    process.env.WX_OPENID = openId
    return { sessionToken: (await call('identity.open', {})).sessionToken }
  }
  const owner = await login(initialOpenId)
  const reporter = await login(otherOpenId)
  const userId = ({ sessionToken }) => documents.get(`sessions/${hashIdentitySessionToken(sessionToken)}`).userId
  const ownerId = userId(owner)
  const reporterId = userId(reporter)
  const roleKey = `maintainers/${reporterId}`
  const mutation = (requestId, auth = owner) => ({ ...auth, mutation: { requestId, startedAtMs: now() } })
  const postKey = postId => `posts/${postId}`
  const asset = imageId => documents.get(`media_assets/${imageId}`)
  const objectKey = key => `media_objects/${storageKey('object', scope.environmentId, key)}`
  const work = (post, imageId) => documents.get(`work_items/${imageReviewWorkId({ ...post, imageId })}`)
  const status = draftId => call('community.draftStatus', { draftId }, owner)
  const mine = postId => call('community.myPost', { postId }, owner)
  const useOwner = () => {
    process.env.WX_OPENID = initialOpenId
  }
  const useReporter = () => {
    process.env.WX_OPENID = otherOpenId
  }
  useOwner()

  const scoreReport = {
    v: 1,
    roundId: Buffer.alloc(16, 12).toString('base64url'),
    nodeId: 'local-node',
    methodId: 'local-method',
    finishedAtMs: now() - 9 * dayMs,
    downloadBps: 13_543.45,
    uploadBps: 4_321.01,
    latencyMs: 11.5,
    networkType: 'wifi',
  }
  const scoreClaimKey = `score_claims/${scoreKeyFor(scope, scoreReport.roundId)}`
  const attachment = {
    source: 'userShared',
    nodeLabel: '本地节点',
    downloadBps: scoreReport.downloadBps,
    uploadBps: scoreReport.uploadBps,
    latencyMs: scoreReport.latencyMs,
    networkType: scoreReport.networkType,
  }
  const probe = { ...textDraft, draftId: 'rich-score-probe', scoreReport }
  await fail(event(submit, probe, mutation('score-unspecified')), {
    code: 'BAD_REQUEST',
    retryable: false,
    issues: [{ field: 'scoreReport', reason: 'unsupported' }],
  })
  process.env.SCORE_CATALOG_REVISION = 'precision-speed-empty-v1'
  reload()
  await fail(event(submit, probe, mutation('score-release-empty')), badReport('unregistered_combination'))
  assert.equal(documents.has(scoreClaimKey), false)

  const wx = require('wx-server-sdk')
  const environment = { ...process.env, RANKING_PUBLICATION_LIMIT: '2' }
  const scoreCatalog = createScoreCatalog({
    revision: 'local-fixture',
    combinations: [{
      nodeId: scoreReport.nodeId,
      methodId: scoreReport.methodId,
      nodeLabel: attachment.nodeLabel,
      maxDownloadBps: 100_000,
      maxUploadBps: 100_000,
      networkTypes: ['wifi'],
      acceptsReports: true,
    }],
    deviceModels: [],
  })
  const useFixture = () => setMain(createCloudbaseBusinessHandler(wx, environment, {
    now,
    scoreCatalog,
    mediaStorageForRequest() {
      return {}
    },
  }))

  async function upload(draftId, count) {
    reload()
    const images = Array.from({ length: count }, (_, i) => ({ localImageId: `image-${i}`, sizeBytes: 256, mime: 'image/png' }))
    const { slots } = await call('community.reserveImages', { draftId, images }, mutation(`reserve-${draftId}`), role)
    for (const { imageId, formFields } of slots) {
      cosObjects.set(`/${formFields.key}`, 256)
      assert.equal((await call('community.completeImage', { draftId, imageId }, mutation(`complete-${imageId}`), role)).state, 'ready')
    }
    useFixture()
    return slots.map(({ imageId }) => imageId)
  }

  const database = require('@cloudbase/node-sdk').init({ env: scope.environmentId, secretId: 'local-id', secretKey: 'local-key', retries: 0 }).database()
  const mediaStore = createCloudbaseMediaStore({
    scope,
    getDatabase: () => database,
    runTransaction: cloudbaseMediaRunner(() => database, nodeCloudbaseMediaCollections),
  })
  const reviewStore = createCloudbaseImageReviewStore({ scope, getDatabase: () => database })
  const mediaBindings = createBindings({ store: mediaStore, now, objectLeaseMs: 60_000, randomId: randomUUID })
  const grants = createGrants({ store: mediaStore, now, randomId: randomUUID })
  let mediaUnavailable = false
  const traces = new Map()
  const reviewer = createImageReviewWork({
    appId: scope.appId,
    store: reviewStore,
    processor: {
      ...mediaBindings,
      async process({ sealed }) {
        const variant = {
          mime: 'image/png',
          sizeBytes: 80,
          contentDigest: createHash('sha256').update(sealed.key).digest('hex'),
        }
        return { outcome: 'sanitized', variants: { full: variant, thumb: variant } }
      },
    },
    gateway: {
      async request({ openId }) {
        assert.equal(openId, initialOpenId)
        if (mediaUnavailable) {
          return { outcome: 'unavailable' }
        }
        const traceId = randomUUID()
        traces.set(imageReviewTraceKey(scope.appId, traceId), traceId)
        return { outcome: 'accepted', traceId }
      },
    },
    leaseMs: 10_000,
    now,
  })
  const processImage = (post, imageId) => reviewer.processWork(imageReviewWorkId({ ...post, imageId }), now() + 5000)
  function reviewResult(post, imageId, suggest) {
    const current = work(post, imageId)
    assert.equal(current.state, 'waiting')
    const _id = current.proof.traceKey
    const traceId = traces.get(_id)
    const inbox = {
      _id,
      appId: scope.appId,
      traceId,
      result: { version: 2, errorCode: 0, suggest },
      state: 'pending',
      receivedAtMs: now(),
      nextRunAtMs: now(),
      purgeAtMs: now() + dayMs,
    }
    assert.equal(imageReviewTraceKey(scope.appId, traceId), _id)
    documents.set(`moderation_inbox/${_id}`, inbox)
    return () => reviewStore.transaction(async tx => consumeInbox(tx, scope.appId, await tx.getInbox(_id), now()))
  }

  const draftId = 'rich-draft'
  const [firstId, secondId, replacementId] = await upload(draftId, 3)
  const draft = { ...textDraft, draftId, imageIds: [firstId, secondId], topics: [{ name: '#光纤' }, { name: '上海网络' }], scoreReport }
  const request = mutation('rich-first')
  const postId = communityDraftPostId(ownerId, draftId)
  const publicInput = { postId }
  const grantInput = { postId, imageIds: [firstId], variant: 'full', view: 'public' }
  failReceipt(true)
  await fail(event(submit, draft, request), unavailable)
  failReceipt(false)
  assert.equal(documents.has(scoreClaimKey), false)
  assert.equal(asset(firstId).state, 'ready')
  assert.equal(work({ postId, revision: 1 }, firstId), undefined)
  assert.deepEqual(await status(draftId), { post: null })

  const [pending, replay] = await Promise.all([
    call(submit, draft, request),
    call(submit, { ...draft, scoreReport: Object.fromEntries(Object.entries(scoreReport).reverse()) }, request),
  ])
  assert.deepEqual(pending, { postId, revision: 1, submittedAtMs: now(), state: 'pending' })
  assert.deepEqual(replay, pending)
  const claim = { _id: scoreClaimKey.split('/')[1], ownerId, reportDigest: scoreReportDigest(scoreReport), acceptedAtMs: now() }
  assert.deepEqual(documents.get(scoreClaimKey), claim)
  const row = documents.get(postKey(postId))
  assert.equal(row.reviewSubmissionDigest.length, 64)
  assert.deepEqual(row.reviewTopicApproval.post, { postId, revision: 1, ownerId })
  assert.deepEqual(row.imageIds, draft.imageIds)
  assert.deepEqual(asset(firstId).binding, { postId, revision: 1 })
  assert.deepEqual(await status(draftId), { post: pending })
  assert.deepEqual((await mine(postId)).attachment, attachment)
  assert.deepEqual((await mine(postId)).imageIds, draft.imageIds)
  await fail(event('community.post', publicInput), missing)
  await fail(event(imageGrant, grantInput), missing)
  assert.deepEqual(await call('community.topicSearch', { query: '光纤' }), { items: [] })

  useReporter()
  await fail(event('community.myPost', publicInput, owner), authRequired)
  await fail(event('community.myPost', publicInput, reporter), missing)
  await fail(event(submit, { ...textDraft, draftId: 'other-claim', scoreReport }, mutation('foreign-score', reporter)), badReport('round_conflict'))
  await fail(event(submit, { ...textDraft, draftId: 'wrong-owner', imageIds: [firstId] }, mutation('foreign-image', reporter)), {
    code: 'MEDIA_INVALID',
    retryable: false,
    issues: [{ field: 'imageIds', index: 0, reason: 'image-not-available' }],
  })
  useOwner()
  await fail(event(submit, { ...draft, imageIds: [secondId, firstId] }, request), conflict)

  mediaUnavailable = true
  assert.deepEqual(await processImage(pending, firstId), [])
  const imageUnavailable = { code: 'REVIEW_UNAVAILABLE', retryable: true, issues: [{ field: 'imageIds', index: 0, reason: 'unavailable' }] }
  await fail(event(submit, draft, request), imageUnavailable)
  assert.deepEqual((await mine(postId)).issues, imageUnavailable.issues)
  assert.equal(work(pending, secondId).state, 'cancelled')
  const retryInput = { ...draft, postId, expectedRevision: 1 }
  await fail(event(submit, { ...retryInput, imageIds: [secondId, firstId] }, mutation('different-retry')), conflict)
  await fail(event(submit, {
    ...retryInput,
    scoreReport: { ...scoreReport, roundId: Buffer.alloc(16, 13).toString('base64url') },
  }, mutation('different-confirmed-report')), badReport('round_conflict'))
  const { draftId: _savedDraftId, ...oldRow } = documents.get(postKey(postId))
  documents.set(postKey(postId), oldRow)
  const failedDetail = await mine(postId)
  assert.deepEqual(failedDetail.revisionDraft, { draftId })
  assert.doesNotMatch(JSON.stringify(failedDetail), /reviewTopicApproval|confirmedScoreDigest|ownerId|openId|stagingKey|finishedAtMs/)
  const approvedRetry = {
    draftId: failedDetail.revisionDraft.draftId,
    postId,
    expectedRevision: failedDetail.revision,
    category: failedDetail.category,
    title: failedDetail.title,
    body: failedDetail.body,
    imageIds: failedDetail.imageIds,
    retryUnchanged: true,
  }
  await fail(event(submit, { ...approvedRetry, body: '改过的正文' }, mutation('changed-approved-retry')), conflict)
  await fail(event(submit, { ...approvedRetry, imageIds: [secondId, firstId] }, mutation('changed-image-order')), conflict)
  useReporter()
  await fail(event(submit, approvedRetry, mutation('foreign-approved-retry', reporter)), missing)
  useOwner()
  advance(1000)
  const approvedRequest = mutation('rich-retry')
  const retry = await call(submit, approvedRetry, approvedRequest)
  assert.deepEqual(await call(submit, approvedRetry, approvedRequest), retry)
  assert.equal(retry.revision, 2)
  assert.deepEqual(await call(submit, draft, request), retry)
  assert.equal(documents.get(postKey(postId)).reviewSubmissionDigest, row.reviewSubmissionDigest)
  assert.deepEqual(documents.get(scoreClaimKey), claim)

  mediaUnavailable = false
  assert.deepEqual(await processImage(retry, firstId), [])
  assert.deepEqual(await processImage(retry, secondId), [])
  const reject = reviewResult(retry, secondId, 'risky')
  assert.deepEqual(await reject(), [])
  const rejected = await mine(postId)
  assert.equal(rejected.state, 'rejected')
  assert.deepEqual(rejected.issues, [{ field: 'imageIds', index: 1, reason: 'rejected' }])
  assert.deepEqual(rejected.topics, [{ name: '光纤' }, { name: '上海网络' }])
  const stalePass = reviewResult(retry, firstId, 'pass')
  const retiredKey = objectKey(asset(secondId).variants.full.key)
  const { scoreReport: _report, ...editable } = draft
  const revision = await call(submit, {
    ...editable,
    postId,
    expectedRevision: 2,
    imageIds: [firstId, replacementId],
    topics: rejected.topics,
    reuseConfirmedAttachment: true,
  }, mutation('rich-replace'))
  assert.equal(revision.state, 'pending')
  assert.equal(revision.revision, 3)
  assert.equal(work(retry, firstId).state, 'cancelled')
  assert.deepEqual(await stalePass(), [])
  assert.equal((await mine(postId)).state, 'pending')
  assert.equal(asset(secondId).state, 'retired')
  assert.ok(documents.get(retiredKey).cleanupAtMs > now())
  assert.deepEqual(asset(firstId).binding, { postId, revision: 3 })
  assert.deepEqual(await processImage(revision, firstId), [])
  assert.deepEqual(await processImage(revision, replacementId), [])
  const passFirst = reviewResult(revision, firstId, 'pass')
  const passReplacement = reviewResult(revision, replacementId, 'pass')
  advance(2000)
  assert.deepEqual(await Promise.all([passFirst(), passReplacement()]), [[], []])
  const published = await call(submit, draft, request)
  assert.deepEqual(published, { ...revision, state: 'published', publishedAtMs: now() })
  assert.deepEqual(documents.get(scoreClaimKey), claim)
  const post = await call('community.post', publicInput)
  assert.deepEqual(post.imageIds, [firstId, replacementId])
  assert.equal(post.coverImageId, firstId)
  assert.deepEqual(post.attachment, attachment)
  assert.deepEqual(post.topics.map(({ name }) => name), ['光纤', '上海网络'])
  assert.deepEqual((await mine(postId)).topics, post.topics)
  assert.deepEqual((await mine(postId)).attachment, attachment)
  const minePage = await call('community.mine', { limit: 1 }, owner)
  assert.equal(minePage.items[0].coverImageId, firstId)
  const summary = (await call('community.list', { limit: 1 })).items[0]
  assert.equal(summary.coverImageId, firstId)
  assert.equal(summary.imageCount, 2)
  const topicInput = { topicId: post.topics[0].topicId, limit: 1 }
  const page = await call('community.topicPosts', topicInput)
  assert.equal(page.topic.publicPostCount, 1)
  assert.deepEqual(page.items, [summary])
  assert.doesNotMatch(JSON.stringify({ post, page, author: await mine(postId) }), /community-media|reviewPublication|ownerId|confirmedScoreDigest|finishedAtMs|local-method|fixture-trusted-openid/)

  const publicGrant = await call(imageGrant, grantInput)
  assert.equal((await grants.authorizeImageRead({ ...publicGrant, imageId: firstId, variant: 'full' })).status, 200)
  const ownGrant = await call(imageGrant, { ...grantInput, view: 'mine' }, owner)
  await fail(event('community.deletePost', { postId, expectedRevision: published.revision, unpublishedOnly: true }, mutation('delete-raced-publication')), conflict)
  const lostObject = objectKey(asset(firstId).variants.thumb.key)
  const savedObject = documents.get(lostObject)
  documents.delete(lostObject)
  assert.deepEqual((await call('community.post', publicInput)).imageIds, [replacementId])
  await fail(event(imageGrant, grantInput), missing)
  documents.set(lostObject, savedObject)

  const rankingBefore = [...documents].filter(([key]) => /^rank_(?:records|clocks|intervals)\//.test(key))
  const scoreOnlyInput = { ...textDraft, draftId: 'score-only', scoreReport }
  const scoreOnly = await call(submit, scoreOnlyInput, mutation('author-score-only'))
  assert.deepEqual((await call('community.post', { postId: scoreOnly.postId })).attachment, attachment)
  await fail(event(submit, { ...scoreOnlyInput, draftId: 'score-quota' }, mutation('score-quota')), { code: 'RATE_LIMITED', retryable: false })
  await fail(event(submit, {
    ...scoreOnlyInput,
    draftId: 'modified-round',
    scoreReport: { ...scoreReport, downloadBps: scoreReport.downloadBps + 0.01 },
  }, mutation('changed-score')), badReport('round_conflict'))
  assert.deepEqual([...documents].filter(([key]) => /^rank_(?:records|clocks|intervals)\//.test(key)), rankingBefore)

  useReporter()
  const { reportId } = await call('community.report', { targetType: 'post', targetId: postId, reason: 'other' }, mutation('rich-report', reporter))
  const evidenceInput = { reportId }
  await fail(event('moderation.report', evidenceInput, reporter), forbidden)
  documents.set(roleKey, { _id: reporterId, enabled: true })
  const reportGrantInput = { ...grantInput, view: 'report', reportId }
  assert.deepEqual((await call('moderation.report', evidenceInput, reporter)).imageIds, [firstId, replacementId])
  await fail(event(imageGrant, { ...reportGrantInput, reportId: 'wrong-case' }, reporter), missing)
  const takeDownInput = { reportId, expectedTargetRevision: revision.revision }
  failReceipt(true)
  await fail(event('moderation.takeDown', takeDownInput, mutation('rich-takedown', reporter)), unavailable)
  failReceipt(false)
  assert.equal((await call('community.post', publicInput)).revision, 3)
  assert.equal((await call('moderation.takeDown', takeDownInput, mutation('rich-takedown', reporter))).outcome, 'takenDown')
  await fail(event('community.post', publicInput), missing)
  await fail(event(imageGrant, grantInput), missing)
  assert.equal((await call('community.topicPosts', topicInput)).topic.publicPostCount, 0)
  for (const grant of [publicGrant, ownGrant]) {
    assert.equal((await grants.authorizeImageRead({ ...grant, imageId: firstId, variant: 'full' })).status, 404)
  }
  assert.deepEqual((await call('moderation.report', evidenceInput, reporter)).imageIds, [firstId, replacementId])
  const reportGrant = await call(imageGrant, reportGrantInput, reporter)
  assert.equal((await grants.authorizeImageRead({ ...reportGrant, imageId: firstId, variant: 'full' })).status, 200)
  documents.delete(lostObject)
  assert.deepEqual((await call('moderation.report', evidenceInput, reporter)).imageIds, [replacementId])
  await fail(event(imageGrant, reportGrantInput, reporter), missing)
  documents.set(lostObject, savedObject)
  documents.set(roleKey, { _id: reporterId, enabled: false })
  await fail(event('moderation.report', evidenceInput, reporter), forbidden)
  assert.equal((await grants.authorizeImageRead({ ...reportGrant, imageId: firstId, variant: 'full' })).status, 404)
  useOwner()
  const takenDown = await mine(postId)
  assert.equal(takenDown.state, 'takenDown')
  await fail(event(submit, draft, request), missing)
  await call('community.deletePost', { postId, expectedRevision: takenDown.revision }, mutation('delete-taken-down'))
  await fail(event('community.myPost', publicInput, owner), missing)
  useReporter()
  documents.set(roleKey, { _id: reporterId, enabled: true })
  assert.deepEqual((await call('moderation.report', evidenceInput, reporter)).imageIds, [firstId, replacementId])
  useOwner()

  const [textImage] = await upload('text-review-draft', 1)
  const textReviewDraft = { ...textDraft, draftId: 'text-review-draft', title: '文字暂不可审', imageIds: [textImage] }
  const textRequest = mutation('text-unavailable')
  setReview({ unavailable: textReviewDraft.title })
  await fail(event(submit, textReviewDraft, textRequest), {
    code: 'REVIEW_UNAVAILABLE',
    retryable: true,
    issues: [{ field: 'title', reason: 'unavailable' }],
  })
  const textUnavailable = (await status(textReviewDraft.draftId)).post
  assert.equal(textUnavailable.state, 'reviewUnavailable')
  assert.equal(work(textUnavailable, textImage), undefined)
  setReview({ rejected: textReviewDraft.title })
  const textRetry = { ...textReviewDraft, postId: textUnavailable.postId, expectedRevision: textUnavailable.revision }
  await fail(event(submit, textRetry, mutation('text-rejected')), {
    code: 'CONTENT_REJECTED',
    retryable: false,
    issues: [{ field: 'title', reason: 'rejected' }],
  })
  const textRejected = (await status(textReviewDraft.draftId)).post
  assert.equal(textRejected.revision, 2)
  assert.deepEqual((await mine(textRejected.postId)).issues, [{ field: 'title', reason: 'rejected' }])

  const topicRejected = { ...textRetry, title: textDraft.title, expectedRevision: textRejected.revision, topics: [{ name: '问题话题' }] }
  setReview({ rejected: '问题话题' })
  const topicFailure = { code: 'CONTENT_REJECTED', retryable: false, issues: [{ field: 'topics', index: 0, reason: 'rejected' }] }
  const topicRequest = mutation('topic-rejected')
  await fail(event(submit, topicRejected, topicRequest), topicFailure)
  await fail(event(submit, topicRejected, topicRequest), topicFailure)
  assert.deepEqual((await mine(textRejected.postId)).issues, topicFailure.issues)
  assert.deepEqual(await call('community.topicSearch', { query: '问题话题' }), { items: [] })
  setReview({})
  const allRemoved = await call(submit, {
    ...topicRejected,
    expectedRevision: 3,
    imageIds: [],
    topics: [],
  }, mutation('remove-all'))
  assert.equal(allRemoved.state, 'published')
  assert.equal(allRemoved.revision, 4)
  assert.equal(asset(textImage).state, 'retired')
  assert.deepEqual((await call('community.post', { postId: allRemoved.postId })).imageIds, [])
  assert.equal(documents.get(postKey(allRemoved.postId)).reviewTopicApproval, undefined)

  const [deleteImage] = await upload('delete-pending', 1)
  reload()
  const deleteDraft = { ...textDraft, draftId: 'delete-pending', imageIds: [deleteImage] }
  const deleteRequest = mutation('stage-delete-post')
  loseReceiptResponseAfterReview(deleteDraft.title)
  await fail(event(submit, deleteDraft, deleteRequest), unavailable)
  const toDelete = await call(submit, deleteDraft, deleteRequest)
  assert.deepEqual(await processImage(toDelete, deleteImage), [])
  const latePass = reviewResult(toDelete, deleteImage, 'pass')
  const beforeDelete = await call(imageGrant, {
    postId: toDelete.postId,
    imageIds: [deleteImage],
    variant: 'full',
    view: 'mine',
  }, owner)
  assert.equal((await grants.authorizeImageRead({ ...beforeDelete, imageId: deleteImage, variant: 'full' })).status, 200)
  const deleteInput = { postId: toDelete.postId, expectedRevision: toDelete.revision, unpublishedOnly: true }
  const deletion = mutation('delete-reviewing-post')
  failReceipt(true)
  await fail(event('community.deletePost', deleteInput, deletion), unavailable)
  failReceipt(false)
  assert.equal(work(toDelete, deleteImage).state, 'waiting')
  assert.equal(asset(deleteImage).state, 'bound')
  assert.deepEqual(await call('community.deletePost', deleteInput, deletion), { removed: true })
  assert.deepEqual(await call('community.deletePost', deleteInput, deletion), { removed: true })
  assert.equal(work(toDelete, deleteImage).state, 'cancelled')
  assert.equal(asset(deleteImage).state, 'retired')
  assert.deepEqual(await latePass(), [])
  assert.equal((await grants.authorizeImageRead({ ...beforeDelete, imageId: deleteImage, variant: 'full' })).status, 404)
  assert.deepEqual(await status(deleteDraft.draftId), { post: null })
  await fail(event(submit, deleteDraft, deleteRequest), missing)

  for (const state of ['rejected', 'reviewUnavailable']) {
    const draftId = `delete-${state}`
    const [imageId] = await upload(draftId, 1)
    const pendingPost = await call(submit, { ...textDraft, draftId, imageIds: [imageId] }, mutation(draftId))
    await processImage(pendingPost, imageId)
    await reviewResult(pendingPost, imageId, state === 'rejected' ? 'risky' : null)()
    assert.equal((await mine(pendingPost.postId)).state, state)
    const read = await call(imageGrant, { postId: pendingPost.postId, imageIds: [imageId], variant: 'full', view: 'mine' }, owner)
    const input = { postId: pendingPost.postId, expectedRevision: pendingPost.revision, unpublishedOnly: true }
    useReporter()
    await fail(event('community.deletePost', input, mutation(`foreign-${draftId}`, reporter)), missing)
    useOwner()
    const deletion = mutation(`confirmed-${draftId}`)
    await fail(event('community.deletePost', { ...input, expectedRevision: pendingPost.revision + 1 }, deletion), conflict)
    assert.deepEqual(await call('community.deletePost', input, deletion), { removed: true })
    assert.deepEqual(await call('community.deletePost', input, deletion), { removed: true })
    assert.equal(asset(imageId).state, 'retired')
    assert.equal((await grants.authorizeImageRead({ ...read, imageId, variant: 'full' })).status, 404)
    assert.equal((await call('community.mine', {}, owner)).items.some(item => item.postId === pendingPost.postId), false)
  }

  advance(60_000)
  useFixture()
  const racedReport = { ...scoreReport, roundId: Buffer.alloc(16, 20).toString('base64url') }
  const scoreRace = auth => event(submit, { ...textDraft, draftId: 'claim-race', scoreReport: racedReport }, mutation('claim-race', auth))
  const ownerRequest = invoke(scoreRace(owner))
  useReporter()
  const reporterRequest = invoke(scoreRace(reporter))
  const outcomes = await Promise.all([ownerRequest, reporterRequest])
  const winner = outcomes.findIndex(result => result.ok)
  assert.ok(winner >= 0)
  assert.deepEqual(outcomes[1 - winner].error, badReport('round_conflict'))
  assert.equal(documents.get(`score_claims/${scoreKeyFor(scope, racedReport.roundId)}`).ownerId, [ownerId, reporterId][winner])

  useOwner()
  advance(60_000)
  const failedDraftId = 'sync-review-with-unconfirmed-score'
  const [failedImage] = await upload(failedDraftId, 1)
  const lateScore = { ...scoreReport, roundId: Buffer.alloc(16, 27).toString('base64url') }
  const failedDraft = { ...textDraft, draftId: failedDraftId, imageIds: [failedImage], topics: [{ name: '有线测速' }], scoreReport: lateScore }
  setReview({ unavailable: failedDraft.title })
  await fail(event(submit, failedDraft, mutation('sync-score-fail')), {
    code: 'REVIEW_UNAVAILABLE',
    retryable: true,
    issues: [{ field: 'title', reason: 'unavailable' }],
  })
  const failedPostId = communityDraftPostId(ownerId, failedDraftId)
  const syncFailure = await mine(failedPostId)
  assert.equal(syncFailure.state, 'reviewUnavailable')
  assert.equal(syncFailure.attachment, undefined)
  assert.doesNotMatch(JSON.stringify(syncFailure), /retryScoreReport|roundId|finishedAtMs|local-method/)
  assert.equal(documents.has(`score_claims/${scoreKeyFor(scope, lateScore.roundId)}`), false)
  const syncRetryInput = {
    ...textDraft,
    topics: undefined,
    draftId: syncFailure.revisionDraft.draftId,
    postId: failedPostId,
    expectedRevision: syncFailure.revision,
    imageIds: syncFailure.imageIds,
    retryUnchanged: true,
  }
  setReview({})
  const synced = await call(submit, syncRetryInput, mutation('sync-exact-retry'))
  assert.equal(synced.revision, 2)
  assert.deepEqual((await mine(failedPostId)).attachment, attachment)
  assert.deepEqual((await mine(failedPostId)).topics.map(({ name }) => name), ['有线测速'])
  assert.equal(documents.get(postKey(failedPostId)).retryScoreReport, undefined)
  await processImage(synced, failedImage)
  await reviewResult(synced, failedImage, 'risky')()
  const onlyText = await call(submit, {
    ...textDraft,
    draftId: failedDraftId,
    postId: failedPostId,
    expectedRevision: synced.revision,
    topics: (await mine(failedPostId)).topics,
    reuseConfirmedAttachment: true,
  }, mutation('score-with-all-images-removed'))
  assert.equal(onlyText.state, 'published')
  assert.equal(asset(failedImage).state, 'retired')
  assert.deepEqual((await call('community.post', { postId: failedPostId })).attachment, attachment)
}
