import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目使用 Node 自带运行器验证固定回执顺序。
import { test } from 'node:test'
import { flush, ready, setup, slot } from './fixture.ts'

test('选图与登录回跳不触发网络，当前凭据和再次确认同时成立才允许交接', async () => {
  const fixture = setup()
  const { draft, handoff, handoffs } = fixture
  const auth = fixture.login()
  assert.deepEqual(await draft.confirmUpload({ status: 'confirm-again' }, handoff), { status: 'confirmation-required' })
  assert.deepEqual(await draft.confirmUpload({ status: 'cancelled' }, handoff), { status: 'confirmation-required' })
  assert.deepEqual(await draft.confirmUpload({ status: 'failed', error: { code: 'UNAVAILABLE', retryable: true } }, handoff), {
    status: 'confirmation-required',
  })
  assert.deepEqual(handoffs, [])
  fixture.logout()
  assert.deepEqual(await draft.confirmUpload(auth, handoff), { status: 'auth-required' })
  fixture.login('session-b')
  assert.deepEqual(await draft.confirmUpload(auth, handoff), { status: 'auth-required' })
  const expired = fixture.login('session-a', 100)
  assert.deepEqual(await draft.confirmUpload(expired, handoff), { status: 'auth-required' })
  assert.deepEqual(handoffs, [])
  assert.deepEqual(fixture.order, [])

  await fixture.select('kept')
  fixture.login()
  assert.deepEqual(await draft.confirmUpload({ status: 'confirm-again' }, handoff), { status: 'confirmation-required' })
  assert.equal(draft.getSnapshot().images[0].path, 'kept')
  assert.deepEqual(fixture.order, [])

  draft.remove('local-1')
  const confirmed = fixture.login()
  const submit = draft.confirmUpload(confirmed, handoff)
  assert.equal(draft.confirmUpload(confirmed, handoff), submit)
  assert.deepEqual(await submit, { status: 'ready', imageIds: [] })
  assert.deepEqual(handoffs, [[]])
  assert.deepEqual(fixture.order, [])
})

test('单图失败后继续，重试只处理未完成图片并向发帖流程交接最终顺序', async () => {
  const fixture = setup()
  const { draft, reserves, transfers, completions, order, handoffs } = fixture
  await fixture.select('one', 'two', 'three')
  const auth = fixture.login()
  const progress: number[] = []
  draft.subscribe(snapshot => progress.push(snapshot.uploadedCount))
  const form = { title: '网络体验', body: '测速结果和配图', topics: [{ topicId: 'topic-a' }], scoreReport: { roundId: 'round-a' } }
  const submissions: (typeof form & { imageIds: readonly string[] })[] = []
  const submit = (imageIds: readonly string[]) => {
    fixture.handoff(imageIds)
    submissions.push({ ...form, imageIds })
  }

  const first = draft.confirmUpload(auth, submit)
  assert.equal(draft.confirmUpload(auth, () => assert.fail('重复确认不能替换当前交接回调')), first)
  assert.equal(draft.moveToCover('local-3'), false)
  assert.equal(draft.remove('local-1'), false)
  assert.deepEqual(await draft.select('camera'), { status: 'busy' })
  assert.deepEqual(reserves[0].args, [
    { draftId: 'draft-fixture', sessionToken: 'session-a' },
    { localImageId: 'local-1', sizeBytes: 200_000, mime: 'image/jpeg' },
  ])
  reserves[0].resolve(slot('local-1'))
  await flush()
  assert.equal(transfers[0].args[1], 'one')
  transfers[0].resolve()
  await flush()
  assert.equal(draft.getSnapshot().uploadedCount, 0)
  completions[0].resolve(ready('asset-local-1'))
  await flush()

  reserves[1].resolve(slot('local-2'))
  await flush()
  transfers[1].reject(new Error('固定上传失败'))
  await flush()
  assert.equal(draft.getSnapshot().images[1].status, 'failed')
  reserves[2].resolve(slot('local-3'))
  await flush()
  transfers[2].resolve()
  await flush()
  completions[1].resolve(ready('asset-local-3'))

  assert.deepEqual(await first, { status: 'failed', localImageIds: ['local-2'] })
  assert.deepEqual(handoffs, [])
  assert.deepEqual(draft.getSnapshot().images.map(image => image.status), ['uploaded', 'failed', 'uploaded'])
  assert.equal(draft.getSnapshot().uploadedCount, 2)
  assert.equal(draft.moveToCover('local-3'), true)
  const retry = draft.confirmUpload(auth, submit)
  assert.equal(draft.confirmUpload(auth, submit), retry)
  await flush()
  assert.deepEqual(reserves[3].args, reserves[1].args)
  reserves[3].resolve(slot('local-2'))
  await flush()
  transfers[3].resolve()
  await flush()
  completions[2].resolve(ready('asset-local-2'))
  const imageIds = ['asset-local-3', 'asset-local-1', 'asset-local-2']
  assert.deepEqual(await retry, { status: 'ready', imageIds })
  assert.deepEqual(handoffs, [imageIds])
  assert.deepEqual(submissions, [{ ...form, imageIds }])
  assert.deepEqual(order, [
    'reserve:local-1',
    'upload:asset-local-1',
    'complete:asset-local-1',
    'reserve:local-2',
    'upload:asset-local-2',
    'reserve:local-3',
    'upload:asset-local-3',
    'complete:asset-local-3',
    'reserve:local-2',
    'upload:asset-local-2',
    'complete:asset-local-2',
  ])
  assert.deepEqual([...new Set(progress)], [0, 1, 2, 3])
})

test('封存回执丢失时重试复用服务端已封存资产，已过期资产不进入交接', async () => {
  const fixture = setup()
  const { draft, handoff, reserves, transfers, completions } = fixture
  await fixture.select('one', 'two')
  const auth = fixture.login()
  const first = draft.confirmUpload(auth, handoff)
  await flush()
  reserves[0].resolve(slot('local-1', 101))
  await flush()
  transfers[0].resolve()
  await flush()
  completions[0].reject(new Error('回执丢失'))
  await flush()
  reserves[1].resolve({ ...slot('local-2', 101), uploaded: true })
  assert.deepEqual(await first, { status: 'failed', localImageIds: ['local-1'] })

  const retry = draft.confirmUpload(auth, handoff)
  await flush()
  reserves[2].resolve({ ...slot('local-1'), uploaded: true })
  assert.deepEqual(await retry, { status: 'ready', imageIds: ['asset-local-1', 'asset-local-2'] })
  assert.equal(transfers.length, 1)
  assert.equal(completions.length, 1)

  fixture.setTime(101)
  assert.equal(draft.getSnapshot().uploadedCount, 1)
  const refreshed = draft.confirmUpload(auth, handoff)
  await flush()
  assert.equal(reserves[3].args[1].localImageId, 'local-2')
  reserves[3].resolve({ ...slot('local-2'), imageId: 'renewed-local-2', uploaded: true })
  assert.deepEqual(await refreshed, { status: 'ready', imageIds: ['asset-local-1', 'renewed-local-2'] })
})

test('同批较早的封存过期时保留较晚的成功图，移除过期图后重新确认', async () => {
  const fixture = setup()
  const { draft, handoff, handoffs, reserves, order } = fixture
  await fixture.select('one', 'two')
  const auth = fixture.login()
  const first = draft.confirmUpload(auth, handoff)
  await flush()
  reserves[0].resolve({ ...slot('local-1', 101), uploaded: true })
  await flush()
  fixture.setTime(101)
  reserves[1].resolve({ ...slot('local-2'), uploaded: true })
  assert.deepEqual(await first, { status: 'failed', localImageIds: ['local-1'] })
  assert.deepEqual(handoffs, [])
  const [expired, valid] = draft.getSnapshot().images
  assert.equal(expired.status, 'failed')
  assert.equal(expired.status === 'failed' && expired.reason, 'expired')
  assert.equal(valid.status, 'uploaded')
  assert.equal(draft.remove('local-1'), true)
  assert.deepEqual(await draft.confirmUpload(auth, handoff), { status: 'ready', imageIds: ['asset-local-2'] })
  assert.deepEqual(handoffs, [['asset-local-2']])
  // 移除配图改调批量取消：只把服务端确认关闭的槽位当作可复用。
  assert.deepEqual(order, ['reserve:local-1', 'reserve:local-2', 'cancel:asset-local-1'])
})

test('上传期间会话失效时停止后续请求，换号后通过服务端重新核对资产', async () => {
  const fixture = setup()
  const { draft, handoff, handoffs, reserves, transfers, completions } = fixture
  await fixture.select('one', 'two')
  const first = draft.confirmUpload(fixture.login('session-a', 101), handoff)
  await flush()
  reserves[0].resolve({ ...slot('local-1'), uploaded: true })
  await flush()
  reserves[1].resolve(slot('local-2'))
  await flush()
  fixture.setTime(101)
  transfers[0].resolve()
  assert.deepEqual(await first, { status: 'auth-required' })
  assert.deepEqual(handoffs, [])
  assert.equal(completions.length, 0)
  assert.equal(draft.getSnapshot().uploadedCount, 0)
  assert.equal(draft.getSnapshot().images.length, 2)

  const second = draft.confirmUpload(fixture.login('session-b'), handoff)
  await flush()
  assert.deepEqual(reserves[2].args[0], { draftId: 'draft-fixture', sessionToken: 'session-b' })
  reserves[2].resolve({ ...slot('local-1'), imageId: 'account-b-1', uploaded: true })
  await flush()
  reserves[3].resolve({ ...slot('local-2'), imageId: 'account-b-2', uploaded: true })
  assert.deepEqual(await second, { status: 'ready', imageIds: ['account-b-1', 'account-b-2'] })
})

test('预留、上传和封存三个阶段均可中止，旧回执无法影响新轮次', async () => {
  for (const stage of ['reserve', 'upload', 'upload-error', 'complete']) {
    const fixture = setup()
    const { draft, handoff, handoffs, reserves, transfers, completions } = fixture
    await fixture.select('one')
    const auth = fixture.login()
    const old = draft.confirmUpload(auth, handoff)
    await flush()
    if (stage !== 'reserve') {
      reserves[0].resolve(slot('local-1'))
      await flush()
    }
    if (stage === 'complete') {
      transfers[0].resolve()
      await flush()
    }
    assert.equal(draft.cancelUpload(), true)
    assert.equal(draft.cancelUpload(), false)
    assert.deepEqual(await old, { status: 'cancelled' })
    assert.equal(reserves[0].aborts, stage === 'reserve' ? 1 : 0)
    assert.equal(transfers[0]?.aborts ?? 0, stage === 'upload' || stage === 'upload-error' ? 1 : 0)
    assert.equal(completions[0]?.aborts ?? 0, stage === 'complete' ? 1 : 0)
    assert.equal(draft.getSnapshot().images[0].status, 'local')

    const replacement = draft.confirmUpload(auth, handoff)
    if (stage === 'reserve') {
      reserves[0].resolve({ ...slot('local-1'), imageId: 'stale', uploaded: true })
    }
    if (stage === 'upload') {
      transfers[0].resolve()
    }
    if (stage === 'upload-error') {
      transfers[0].reject(new Error('中止后迟到的失败'))
    }
    if (stage === 'complete') {
      completions[0].resolve(ready('asset-local-1'))
    }
    await flush()
    assert.deepEqual(handoffs, [])
    assert.equal(draft.getSnapshot().uploadedCount, 0)
    assert.equal(draft.getSnapshot().images[0].status, 'uploading')
    assert.equal(completions.length, stage === 'complete' ? 1 : 0)
    reserves[1].resolve({ ...slot('local-1'), imageId: 'new-asset', uploaded: true })
    assert.deepEqual(await replacement, { status: 'ready', imageIds: ['new-asset'] })
    assert.deepEqual(handoffs, [['new-asset']])
  }
})

test('收到最后封存回执后的同步取消阻止交接，已封存的图片仍可复用', async () => {
  const fixture = setup()
  const { draft, handoff, handoffs, reserves, transfers, completions, order } = fixture
  await fixture.select('one')
  const auth = fixture.login()
  let stopped = false
  const unsubscribe = draft.subscribe((snapshot) => {
    if (snapshot.status === 'uploading' && snapshot.uploadedCount === 1) {
      stopped = draft.cancelUpload()
    }
  })
  const first = draft.confirmUpload(auth, handoff)
  await flush()
  reserves[0].resolve(slot('local-1'))
  await flush()
  transfers[0].resolve()
  await flush()
  completions[0].resolve(ready('asset-local-1'))
  assert.deepEqual(await first, { status: 'cancelled' })
  unsubscribe()
  assert.equal(stopped, true)
  assert.deepEqual(handoffs, [])
  assert.equal(draft.getSnapshot().uploadedCount, 1)

  assert.deepEqual(await draft.confirmUpload(auth, handoff), { status: 'ready', imageIds: ['asset-local-1'] })
  assert.deepEqual(order, ['reserve:local-1', 'upload:asset-local-1', 'complete:asset-local-1'])
  assert.deepEqual(handoffs, [['asset-local-1']])
})

test('创建任务时同步取消也会中止稍后返回的句柄', async () => {
  const fixture = setup()
  const { draft, storage, handoff, handoffs, reserves } = fixture
  await fixture.select('one')
  const reserve = storage.reserve
  Object.assign(storage, {
    reserve(...args: Parameters<typeof reserve>) {
      assert.equal(draft.cancelUpload(), true)
      return reserve(...args)
    },
  })
  assert.deepEqual(await draft.confirmUpload(fixture.login(), handoff), { status: 'cancelled' })
  assert.equal(reserves[0].aborts, 1)
  reserves[0].resolve({ ...slot('local-1'), uploaded: true })
  await flush()
  assert.equal(draft.getSnapshot().uploadedCount, 0)
  assert.deepEqual(handoffs, [])
})
