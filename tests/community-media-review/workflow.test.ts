import { strict as assert } from 'node:assert'
// eslint-disable-next-line test/no-import-node-test -- 审核契约须使用云函数目标版本的 Node 内置运行器复验。
import { test } from 'node:test'
import { mediaReviewInboxId } from '../../server/adapters/cloudbase/media-http/inbox.ts'
import { imageReviewTraceKey, imageReviewWorkId } from '../../server/modules/community-media-review/index.ts'
import { appId, digest, fixture, latch, leaseMs, postId, reviewWindowMs, traceFor, traceForImage } from './fixture.ts'

test('提交回滚与每图工作项的确定寻址', async () => {
  const f = fixture()
  await assert.rejects(f.submit(['a', 'b'], {}, true), /rollback/)
  assert.equal(f.inspect().work.size, 0)
  assert.equal(f.inspect().images.size, 0)
  assert.equal(f.post(), undefined)
  assert.equal((await f.run()).handled, 0)

  await f.submit(['b', 'a'])
  const target = { postId, revision: 1, imageId: 'b' }
  const ids = [target, { ...target, imageId: 'a' }, { ...target, postId: 'another-post' }, { ...target, revision: 2 }].map(item => imageReviewWorkId(item))
  assert.equal(new Set([...ids, imageReviewWorkId(target, 2)]).size, 5)
  assert.equal(f.inspect().work.size, 2)
  assert.equal(f.work('b')?.id, ids[0])
  assert.equal(f.work('a')?.id, ids[1])
  assert.deepEqual(f.post()?.imageIds, ['b', 'a'])
  assert.equal(f.post()?.state, 'pending')
  assert.equal(imageReviewTraceKey(appId, 'trace-a'), mediaReviewInboxId(appId, 'trace-a'))
  assert.notEqual(imageReviewTraceKey('another-app', 'trace-a'), imageReviewTraceKey(appId, 'trace-a'))
})

test('九图乱序、回调先到和重投，并发消费最后两图只公开一次', async () => {
  const f = fixture()
  const ids = Array.from({ length: 9 }, (_, i) => `image-${i}`)
  await f.submit(ids)
  f.hooks.request = async ({ full }) => {
    const traceId = traceFor(full.contentDigest)
    if (traceId === traceForImage(ids[5])) {
      await f.callback(traceId)
    }
    return { outcome: 'accepted', traceId }
  }
  assert.deepEqual(await f.run(), { handled: 9, diagnostics: [] })
  assert.equal(f.requested.length, 9)
  assert.equal(f.processed.length, 9)
  assert.equal(f.work(ids[5])?.state, 'done')
  assert.equal([...f.inspect().work.values()].some(work => 'openId' in work), false)
  assert.equal([...f.inspect().images.values()].every(image => image.state === 'bound' && image.variants && image.sealed === null), true)

  await f.callback('unknown-trace')
  for (const index of [6, 1, 8, 0, 4, 2, 5]) {
    await f.callback(traceForImage(ids[index]))
    await f.callback(traceForImage(ids[index]))
  }
  await f.run()
  assert.equal(f.post()?.state, 'pending')
  assert.equal(f.inspect().topicCount, 0)
  assert.equal(f.inspect().inbox.get(imageReviewTraceKey(appId, 'unknown-trace'))?.state, 'pending')

  f.advance(500)
  await f.callback(traceForImage(ids[7]))
  await f.callback(traceForImage(ids[3]))
  const other = f.makeWorker()
  await Promise.all([f.run(), other.runBatch({ stopAtMs: f.now() + leaseMs })])
  const data = f.inspect()
  assert.equal(f.post()?.state, 'published')
  assert.equal(f.post()?.publishedAtMs, f.now())
  assert.deepEqual(f.post()?.imageIds, ids)
  assert.deepEqual([...data.attachments], [postId])
  assert.deepEqual([...data.topics], [`topic-a/${postId}`])
  assert.equal(data.topicCount, 1)
  await f.callback(traceForImage(ids[3]))
  assert.equal((await f.run()).handled, 0)
  assert.equal(f.inspect().topicCount, 1)
})

test('回调早于 trace 并已被扫描，绑定时立即消费', async () => {
  const f = fixture()
  const entered = latch()
  const release = latch()
  await f.submit(['a'])
  f.hooks.request = async () => {
    await f.callback(traceForImage('a'))
    entered.release()
    await release.wait
    return { outcome: 'accepted', traceId: traceForImage('a') }
  }
  const sending = f.run()
  await entered.wait
  try {
    assert.equal(f.work('a')?.state, 'requesting')
    assert.equal('openId' in f.work('a')!, false)
    assert.equal((await f.makeWorker().runBatch({ stopAtMs: f.now() + leaseMs })).handled, 1)
    assert.equal(f.post()?.state, 'pending')
    const entry = f.inspect().inbox.get(imageReviewTraceKey(appId, traceForImage('a')))
    assert.ok(entry && entry.nextRunAtMs > f.now())
  }
  finally {
    release.release()
    await sending
  }
  assert.equal(f.post()?.state, 'published')
})

test('收件冲突暂停当前尝试，公开前重查已消费回调，公开后的冲突只归档', async () => {
  const f = fixture()
  await f.submit(['a', 'b'])
  await f.run()
  const keyA = imageReviewTraceKey(appId, traceForImage('a'))
  await f.callback(traceForImage('a'))
  await f.run()
  assert.equal(f.inspect().inbox.get(keyA)?.state, 'processed')
  await f.callback(traceForImage('a'), 'risky')
  await f.callback(traceForImage('b'))
  f.hooks.candidates = rows => rows.filter(row => row.id !== keyA)
  await f.run()
  assert.equal(f.post()?.state, 'reviewUnavailable')
  assert.deepEqual(f.post()?.reviewFailure, { code: 'REVIEW_UNAVAILABLE', issues: [{ field: 'imageIds', index: 0, reason: 'unavailable' }] })
  assert.equal(f.inspect().topicCount, 0)
  delete f.hooks.candidates
  assert.deepEqual((await f.run()).diagnostics, ['callbackConflict'])
  await f.callback(traceForImage('a'), 'risky')
  assert.equal((await f.run()).handled, 0)

  const published = fixture()
  await published.submit(['a'])
  await published.run()
  await published.callback(traceForImage('a'))
  await published.run()
  await published.callback(traceForImage('a'), 'review')
  assert.deepEqual((await published.run()).diagnostics, ['callbackConflict'])
  assert.equal(published.post()?.state, 'published')
  assert.equal(published.inspect().topicCount, 1)

  const early = fixture()
  await early.submit(['a'])
  early.hooks.request = async () => {
    const traceId = traceForImage('a')
    await early.callback(traceId)
    await early.callback(traceId, 'review')
    return { outcome: 'accepted', traceId }
  }
  assert.deepEqual((await early.run()).diagnostics, ['callbackConflict'])
  assert.equal(early.post()?.state, 'reviewUnavailable')
})

test('已通过图片的净化摘要变化或错绑的 attempt 均不能公开', async () => {
  const f = fixture()
  await f.submit(['a', 'b'])
  await f.run()
  await f.callback(traceForImage('a'))
  await f.run()
  await f.transaction(async (tx) => {
    const image = await tx.getImage('a')
    assert.ok(image?.state === 'bound' && image.variants)
    await tx.putImage({ ...image, variants: { ...image.variants, full: { ...image.variants.full, contentDigest: digest('mismatch') } } })
  })
  await f.callback(traceForImage('b'))
  await f.run()
  assert.equal(f.post()?.state, 'reviewUnavailable')
  assert.equal(f.inspect().topicCount, 0)

  const wrongAttempt = fixture()
  await wrongAttempt.submit(['a'])
  await wrongAttempt.run()
  await wrongAttempt.transaction(async (tx) => {
    const trace = await tx.getTrace(imageReviewTraceKey(appId, traceForImage('a')))
    assert.ok(trace)
    await tx.putTrace({ ...trace, attempt: trace.attempt + 1 })
  })
  await wrongAttempt.callback(traceForImage('a'))
  await wrongAttempt.run()
  assert.equal(wrongAttempt.post()?.state, 'pending')
  wrongAttempt.advance(reviewWindowMs)
  await wrongAttempt.run()
  assert.equal(wrongAttempt.post()?.state, 'reviewUnavailable')
})

test('失败问题按原序排列，修订后旧版回调仅归档', async () => {
  const f = fixture()
  await f.submit(['b', 'a', 'c'])
  await f.run()
  await f.callback(traceForImage('a'), 'risky')
  await f.run()
  await f.callback(traceForImage('b'), 'review')
  await f.run()
  assert.equal(f.post()?.state, 'rejected')
  assert.deepEqual(f.post()?.reviewFailure, {
    code: 'CONTENT_REJECTED',
    issues: [{ field: 'imageIds', index: 0, reason: 'rejected' }, { field: 'imageIds', index: 1, reason: 'rejected' }],
  })

  await f.submit(['c', 'd'], { expectedRevision: 1, mode: 'revise', submissionDigest: digest('edited submission') })
  await f.callback(traceForImage('c'))
  f.hooks.request = async ({ full }) => ({ outcome: 'accepted', traceId: `v2-${traceFor(full.contentDigest)}` })
  await f.run()
  assert.equal(f.post()?.state, 'pending')
  assert.equal(f.post()?.revision, 2)
  assert.equal(f.work('c', 1)?.state, 'cancelled')
  assert.equal(f.work('c', 2)?.state, 'waiting')
  assert.equal(f.inspect().inbox.get(imageReviewTraceKey(appId, traceForImage('c')))?.state, 'archived')
  assert.equal(f.processed.length, 4)
  await f.callback(`v2-${traceForImage('d')}`)
  await f.callback(`v2-${traceForImage('c')}`)
  await f.run()
  assert.equal(f.post()?.state, 'published')
})

test('只接受截止前的有效 V2 结果，暂不可用不会自动重发', async () => {
  for (const input of [{ version: 1, suggest: null }, { errorCode: 2, suggest: null }, { suggest: null }] as const) {
    const f = fixture()
    await f.submit(['a'])
    await f.run()
    await f.callback(traceForImage('a'), null, input)
    await f.run()
    assert.equal(f.post()?.state, 'reviewUnavailable')
    f.advance(reviewWindowMs)
    await f.run()
    assert.equal(f.requested.length, 1)
  }

  const beforeDeadline = fixture()
  await beforeDeadline.submit(['a'])
  await beforeDeadline.run()
  beforeDeadline.advance(reviewWindowMs - 1)
  await beforeDeadline.callback(traceForImage('a'))
  beforeDeadline.advance(10)
  beforeDeadline.hooks.candidates = rows => rows.filter(row => row.kind === 'work')
  await beforeDeadline.run()
  assert.equal(beforeDeadline.post()?.state, 'published')

  const afterDeadline = fixture()
  await afterDeadline.submit(['a'])
  await afterDeadline.run()
  afterDeadline.advance(reviewWindowMs)
  await afterDeadline.callback(traceForImage('a'))
  await afterDeadline.run()
  assert.equal(afterDeadline.post()?.state, 'reviewUnavailable')
  assert.equal(afterDeadline.requested.length, 1)
})

test('微信已受理但 trace 写入失败，显式原样重试前只调用一次', async () => {
  const f = fixture()
  await f.submit(['a'])
  f.hooks.trace = () => {
    throw new Error('private trace persistence error')
  }
  assert.deepEqual(await f.run(), { handled: 1, diagnostics: ['maintenanceFailed'] })
  assert.equal(f.work('a')?.state, 'requesting')
  assert.equal(f.inspect().traces.size, 0)
  await f.callback(traceForImage('a'))
  delete f.hooks.trace
  await f.run()
  f.advance(leaseMs)
  await f.run()
  assert.equal(f.requested.length, 1)
  assert.equal(f.post()?.state, 'reviewUnavailable')
  await assert.rejects(f.submit(['a'], { expectedRevision: 1, mode: 'revise' }), { code: 'CONFLICT' })
  await assert.rejects(f.submit(['a'], { expectedRevision: 1, mode: 'retryUnchanged', submissionDigest: digest('changed body') }), { code: 'CONFLICT' })
  await assert.rejects(f.submit(['b'], { expectedRevision: 1, mode: 'retryUnchanged' }), { code: 'CONFLICT' })
  assert.equal(f.post()?.revision, 1)
  assert.equal(f.inspect().work.size, 1)

  await f.submit(['a'], { expectedRevision: 1, mode: 'retryUnchanged' })
  f.hooks.request = async () => ({ outcome: 'accepted', traceId: 'fresh.trace' })
  await f.run()
  assert.equal(f.requested.length, 2)
  assert.equal(f.processed.length, 1)
  assert.equal(f.post()?.state, 'pending')
  await f.callback('fresh.trace')
  await f.run()
  assert.equal(f.post()?.state, 'published')
  assert.equal(f.post()?.revision, 2)
})

test('处理租约可领取并隔离迟到写回，处理失败区分不可用与需换图', async () => {
  const f = fixture()
  await f.submit(['a'])
  const entered = latch()
  const release = latch()
  f.hooks.process = async ({ sealed }) => {
    entered.release()
    await release.wait
    const metadata = { mime: 'image/png', sizeBytes: 20, contentDigest: digest(sealed.key) } as const
    return { outcome: 'sanitized', variants: { full: metadata, thumb: metadata } }
  }
  const running = f.run()
  await entered.wait
  try {
    f.advance(leaseMs)
    delete f.hooks.process
    await f.makeWorker().runBatch({ stopAtMs: f.now() + leaseMs })
    assert.equal(f.work('a')?.state, 'waiting')
  }
  finally {
    release.release()
    await running
  }
  assert.equal(f.requested.length, 1)
  assert.notEqual(f.processed[0].keys.full, f.processed[1].keys.full)
  await f.callback(traceForImage('a'))
  await f.run()
  assert.equal(f.post()?.state, 'published')

  const invalid = fixture()
  await invalid.submit(['a'])
  invalid.hooks.process = async () => ({ outcome: 'unsupported' })
  await invalid.run()
  assert.equal(invalid.requested.length, 0)
  assert.deepEqual(invalid.post()?.reviewFailure, { code: 'CONTENT_REJECTED', issues: [{ field: 'imageIds', index: 0, reason: 'unsupported' }] })
  assert.equal('openId' in invalid.work('a')!, false)
})

test('净化暂时失败等待对象租约到期，处理三次后停止', async () => {
  const f = fixture()
  await f.submit(['a'])
  f.hooks.process = async () => ({ outcome: 'unavailable' })
  await f.run()
  f.advance(10_000)
  assert.equal((await f.run()).handled, 0)
  f.advance(leaseMs - 10_000)
  await f.run()
  f.advance(leaseMs)
  await f.run()
  assert.equal(f.processed.length, 3)
  assert.equal(f.post()?.state, 'reviewUnavailable')
  assert.equal(f.requested.length, 0)
  assert.equal('openId' in f.work('a')!, false)
})

test('删帖、下架或重复 trace 都不能推进公开', async () => {
  for (const state of ['deleted', 'takenDown'] as const) {
    const f = fixture()
    await f.submit(['a'])
    const entered = latch()
    const release = latch()
    f.hooks.request = async () => {
      entered.release()
      await release.wait
      return { outcome: 'accepted', traceId: traceForImage('a') }
    }
    const sending = f.run()
    await entered.wait
    try {
      await f.remove(state, state === 'deleted')
    }
    finally {
      release.release()
      await sending
    }
    await f.callback(traceForImage('a'))
    f.advance(reviewWindowMs)
    await f.run()
    assert.equal(f.work('a')?.state, 'cancelled')
    assert.equal(f.post()?.state, state)
    assert.equal(f.inspect().topicCount, 0)
  }

  const collision = fixture()
  await collision.submit(['a', 'b'])
  collision.hooks.request = async () => ({ outcome: 'accepted', traceId: 'same-trace' })
  assert.deepEqual((await collision.run()).diagnostics, ['traceCollision'])
  await collision.callback('same-trace')
  await collision.run()
  assert.equal(collision.inspect().traces.get(imageReviewTraceKey(appId, 'same-trace'))?.state, 'conflict')
  assert.equal(collision.post()?.state, 'reviewUnavailable')
})

test('公开事务失败会同时回滚图片结果、收件、帖子、附件、话题关联和计数', async () => {
  const f = fixture()
  await f.submit(['a'])
  await f.run()
  await f.callback(traceForImage('a'))
  f.hooks.publish = () => {
    throw new Error('fixture publication rollback')
  }
  assert.deepEqual((await f.run()).diagnostics, ['maintenanceFailed'])
  const data = f.inspect()
  assert.equal(f.work('a')?.state, 'waiting')
  assert.equal(data.inbox.get(imageReviewTraceKey(appId, traceForImage('a')))?.state, 'pending')
  assert.equal(f.post()?.state, 'pending')
  assert.equal(data.topicCount, 0)
  assert.equal(data.attachments.size, 0)
  assert.equal(data.topics.size, 0)
  delete f.hooks.publish
  f.advance(50)
  await f.run()
  assert.equal(f.post()?.state, 'published')
  assert.equal(f.post()?.publishedAtMs, f.now())
  assert.equal(f.inspect().topicCount, 1)
  assert.equal(f.requested.length, 1)
})

test('批次最多扫描五十条，只在剩余时限内领取', async () => {
  const f = fixture()
  for (let index = 0; index < 55; index++) {
    await f.callback(`orphan-${index}`)
  }
  assert.equal((await f.run(0)).handled, 0)
  assert.equal((await f.run()).handled, 50)
  assert.equal((await f.run()).handled, 5)
  assert.deepEqual(f.scanLimits, [50, 50])
  f.advance(reviewWindowMs)
  assert.equal((await f.run()).handled, 50)
  assert.equal((await f.run()).handled, 5)
  assert.ok([...f.inspect().inbox.values()].every(entry => entry.state === 'archived'))
  assert.equal(f.requested.length, 0)
})

test('同实例只并发处理两图，预算用尽后停止领取', async () => {
  const f = fixture()
  const entered = latch()
  const release = latch()
  let active = 0
  await f.submit(['a', 'b', 'c', 'd'])
  f.hooks.process = async () => {
    if (++active === 2) {
      entered.release()
    }
    await release.wait
    return { outcome: 'unavailable' }
  }
  const running = f.run(5)
  await entered.wait
  try {
    assert.equal(active, 2)
    assert.equal((await f.run()).handled, 0)
    f.advance(5)
  }
  finally {
    release.release()
  }
  assert.equal((await running).handled, 2)
  assert.equal(f.requested.length, 0)
  assert.equal([...f.inspect().work.values()].filter(work => work.state === 'pending' && work.leaseVersion === 0).length, 2)
})
