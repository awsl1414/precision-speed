import type { MediaInspectionCursors } from '../../server/adapters/cloudbase/media-maintenance/runner.ts'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 维护原生依赖及子进程使用 Node 24.11.1 的独立验收运行器。
import { test as it } from 'node:test'
import { createMaintenanceProcessor } from '../../server/adapters/cloudbase/media-maintenance/processing.ts'
import { createMaintenanceRunner } from '../../server/adapters/cloudbase/media-maintenance/runner.ts'
import { mediaLimits } from '../../server/modules/community-media/index.ts'
import { latch, reviewWindowMs } from '../community-media-review/fixture.ts'
import { context, cosBucket, functionTimeoutMs, nowMs, png, reserveMs, sealedKey, setup } from './fixture.ts'

const imagePath = '/wxa/media_check_async'
const tokenPath = '/cgi-bin/stable_token'
function aborts(signal: AbortSignal) {
  return new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('request did not abort')), 2000)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason)
    }, { once: true })
  })
}

it('真实净化并确认两份 COS 派生后才提交 V2，同实例重叠调用跳过且只并行两张', { timeout: 10_000 }, async () => {
  const t = setup()
  const bytes = png()
  await t.submit({ first: bytes, second: bytes, third: bytes })
  const entered = latch()
  const release = latch()
  let reads = 0
  t.hooks.cos = async ({ method, key }) => {
    if (method === 'GET' && key && ++reads <= 2) {
      if (reads === 2) {
        entered.release()
      }
      await release.wait
    }
  }
  const invoke = t.create()
  const first = invoke(context())
  try {
    await entered.wait
    assert.equal(reads, 2)
    assert.equal((await invoke(context('2'))).status, 'busy')
    assert.equal(t.requests.open.length, 1)
    assert.equal(t.requests.wechat.length, 0)
  }
  finally {
    release.release()
  }
  const result = await first
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.review, { handled: 3, diagnostics: [] })
  assert.equal(reads, 3)
  assert.equal(t.derived.size, 6)
  assert.equal(t.requests.wechat.filter(request => request.url.pathname === tokenPath).length, 1)
  assert.equal(t.requests.wechat.filter(request => request.url.pathname === imagePath).length, 3)
  assert.equal(t.requests.sts.length, 3)
  assert.equal(t.requests.sts[0].headers.get('x-tc-token'), 'scf-token-1')
  assert.equal(t.requests.sts[0].headers.get('authorization'), 'TC3-HMAC-SHA256 Credential=SCF-1/2026-01-02/sts/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=0f68812b7aa6302fc7abeadb7a5a5e0d8fd32425a5ff253263434f8e9115f3e0')
  for (const stored of t.derived.values()) {
    assert.equal(stored.bytes.includes('Private camera owner'), false)
    assert.equal(stored.headers.get('x-cos-meta-content-sha256'), createHash('sha256').update(stored.bytes).digest('hex'))
  }
  assert.equal(t.f.post()?.state, 'pending')
  assert.equal(JSON.stringify(result).includes('trace-'), false)
  assert.equal(JSON.stringify(result).includes('private'), false)

  for (const traceId of t.traceIds.slice().reverse()) {
    await t.f.callback(traceId)
  }
  t.f.advance(functionTimeoutMs)
  const next = await invoke({ time_limit_in_ms: functionTimeoutMs, environment: JSON.stringify(context('2')) })
  assert.equal(next.cleanup.cleaned, 3)
  assert.equal(t.source.size, 0)
  assert.equal(t.derived.size, 6)
  assert.equal(t.requests.cos.filter(request => request.method === 'DELETE').every(request => request.headers.get('x-cos-security-token') === 'scf-token-2'), true)
  assert.equal(t.f.post()?.state, 'published')
  assert.equal(t.f.inspect().topicCount, 1)
})

it('缩略图写入部分失败时兄弟任务可以推进，过期后只重做失败的尝试', async () => {
  const t = setup()
  await t.submit({ first: png(), second: png() })
  let rejectedThumb = ''
  t.hooks.cos = ({ method, key }) => {
    const current = t.f.inspect().images.get('first')
    if (method === 'PUT' && key.endsWith('/thumb') && current?.state === 'bound' && current.derivation
      && key.includes(`/${current.derivation.attemptId}/`)) {
      rejectedThumb = key
      return new Response(null, { status: 403 })
    }
  }
  const invoke = t.create()
  await invoke(context())
  assert.ok(rejectedThumb)
  assert.equal(t.f.work('first')?.state, 'pending')
  assert.equal(t.f.work('second')?.state, 'waiting')
  assert.equal(t.traceIds.length, 1)
  const abandonedFull = rejectedThumb.replace(/thumb$/, 'full')
  assert.ok(t.derived.has(abandonedFull))

  t.f.advance(functionTimeoutMs)
  t.hooks.cos = undefined
  await invoke(context('2'))
  assert.equal(t.f.work('first')?.state, 'waiting')
  assert.equal(t.traceIds.length, 2)
  assert.equal(t.requests.wechat.filter(request => request.url.pathname === tokenPath).length, 1)
  assert.equal(t.requests.sts.at(-1)?.headers.get('x-tc-token'), 'scf-token-2')
  assert.ok(t.derived.has(abandonedFull))
  assert.ok(!t.derived.has(rejectedThumb))
  t.f.advance(mediaLimits.orphanGraceMs)
  await invoke(context())
  assert.equal(t.derived.has(abandonedFull), false)
})

it('区分不支持的容器、损坏字节和净化子进程到期', async () => {
  for (const [bytes, reason] of [[Buffer.from('not an image'), 'unsupported'], [png().subarray(0, -1), 'invalid']] as const) {
    const t = setup()
    await t.submit({ only: bytes })
    await t.create()(context())
    assert.deepEqual(t.f.post()?.reviewFailure?.issues, [{ field: 'imageIds', index: 0, reason }])
    assert.equal(t.derived.size, 0)
    assert.equal(t.requests.sts.length, 0)
  }

  const start = Date.now()
  const processor = createMaintenanceProcessor({ beginDerivation: async () => null, commitDerivation: async () => false }, {
    readSealedImage: async () => png(),
    writeSanitizedImages: async () => assert.fail('expired child must not write'),
  }, () => start)
  assert.deepEqual(await processor.process({
    attemptId: 'deadline',
    sealed: { key: sealedKey('child'), sizeBytes: png().length, etag: 'etag' },
    keys: { full: 'community-media/derived/deadline/full', thumb: 'community-media/derived/deadline/thumb' },
    writeUntilMs: start + 1,
  }), { outcome: 'unavailable' })
})

it('以 STS 实际失效时间验证 40 分钟，只有覆盖该窗口才提交微信', async () => {
  for (const [ttl, allowed] of [[2399, false], [2400, true]] as const) {
    const t = setup()
    await t.submit({ only: png() })
    t.hooks.sts = () => t.stsResponse(ttl)
    await t.create()(context())
    assert.equal(t.requests.sts.length, 1)
    assert.equal(t.requests.wechat.some(request => request.url.pathname === imagePath), allowed)
    assert.equal(t.f.post()?.state, allowed ? 'pending' : 'reviewUnavailable')
  }
})

it('工作租约早于函数截止时中止 STS 及微信请求，超时后按既有工作接续处理', async () => {
  const processingBudgetMs = 9000
  const requestBudgetMs = 1100
  for (const stage of ['sts', 'wechat'] as const) {
    const t = setup()
    await t.submit({ only: png() })
    t.f.advance(reviewWindowMs - processingBudgetMs)
    t.hooks.cos = ({ method, key }) => {
      if (method === 'HEAD' && key.endsWith('/thumb')) {
        t.f.advance(processingBudgetMs - requestBudgetMs)
      }
    }
    let aborted = false
    t.hooks[stage] = async ({ url, signal }) => {
      if (stage === 'sts' || url.pathname === imagePath) {
        signal.addEventListener('abort', () => {
          aborted = true
          t.f.advance(requestBudgetMs)
        }, { once: true })
        return aborts(signal)
      }
    }
    const invoke = t.create()
    await invoke(context())
    assert.equal(aborted, true)
    assert.equal(t.f.work('only')?.state, 'requesting')
    const [read] = t.requests.cos
    const [, end] = /q-sign-time=(\d+;\d+)/.exec(read.headers.get('authorization') ?? '')?.[1].split(';').map(Number) ?? []
    assert.equal(end, (nowMs + reviewWindowMs) / 1000)
    const sent = t.requests.wechat.filter(request => request.url.pathname === imagePath).length
    assert.equal(sent, stage === 'wechat' ? 1 : 0)
    await invoke(context('2'))
    assert.equal(t.requests.wechat.filter(request => request.url.pathname === imagePath).length, sent)
    assert.equal(t.f.post()?.state, 'reviewUnavailable')
  }
})

it('函数预算耗尽不启动下一次删除且可用新租约确认 COS 已不存在', async () => {
  const t = setup()
  const first = sealedKey('first-delete')
  const second = sealedKey('second-delete')
  await t.f.transaction(async (tx) => {
    await tx.putObject({ kind: 'orphan', key: first, cleanupAtMs: t.f.now() })
    await tx.putObject({ kind: 'orphan', key: second, cleanupAtMs: t.f.now() })
  })
  t.hooks.cos = ({ method }) => {
    assert.equal(method, 'DELETE')
    t.f.advance(2_000)
    return new Response(null, { status: 204 })
  }
  const invoke = t.create()
  const exhausted = await invoke({ ...context(), getRemainingTimeInMillis: () => reserveMs + 2_000 })
  assert.equal(exhausted.status, 'budgetExhausted')
  assert.equal(t.requests.cos.length, 1)
  assert.equal(t.f.inspect().objects.get(first)?.deleted, undefined)
  assert.ok(t.f.inspect().objects.get(first)?.cleanupLease)
  assert.equal(t.f.inspect().objects.get(second)?.cleanupLease, undefined)
  t.f.advance(functionTimeoutMs)
  t.hooks.cos = undefined
  assert.equal((await invoke(context())).cleanup.cleaned, 2)
  assert.equal(t.f.inspect().objects.get(first)?.deleted, true)
  assert.equal(t.f.inspect().objects.get(second)?.deleted, true)
})

it('对象巡检以独占前缀续页，观察失败时保留游标，随后按宽限清理', async () => {
  const t = setup()
  const first = sealedKey('first-orphan')
  const second = sealedKey('second-orphan')
  const marker = 'community-media/sealed/first-orphan-nonmedia/opaque'
  let checkpoint: Awaited<ReturnType<MediaInspectionCursors['read']>> = null
  let version = 0
  const cursors: MediaInspectionCursors = {
    async read(_kind, budget) {
      assert.ok(budget.stopAtMs > t.f.now() && !budget.signal.aborted)
      return checkpoint
    },
    async advance(input) {
      assert.equal(input.kind, 'sealed')
      assert.equal(input.version, checkpoint?.version ?? null)
      checkpoint = { version: String(++version), marker: input.marker }
      return true
    },
  }
  t.hooks.cos = ({ url, key }) => {
    if (key) {
      return
    }
    assert.equal(url.searchParams.get('prefix'), 'community-media/sealed/')
    assert.equal(url.searchParams.get('max-keys'), '50')
    const nextPage = url.searchParams.get('marker') === marker
    const keys = nextPage ? [second] : [first, marker]
    const continuation = nextPage ? '' : `<NextMarker>${encodeURIComponent(marker)}</NextMarker>`
    return new Response(`<ListBucketResult><Name>${cosBucket}</Name><EncodingType>url</EncodingType><IsTruncated>${!nextPage}</IsTruncated>${keys.map(key => `<Contents><Key>${encodeURIComponent(key)}</Key></Contents>`).join('')}${continuation}</ListBucketResult>`)
  }
  let failObservation = true
  let expired = 60
  const overrides = {
    inspectionKinds: ['sealed'] as const,
    async openPersistence() {
      return {
        imageReview: t.f.store,
        media: {
          ...t.media,
          transaction: (...args: Parameters<typeof t.media.transaction>) => {
            if (failObservation) {
              return Promise.reject(new Error('private persistence detail'))
            }
            return t.media.transaction(...args)
          },
        } as typeof t.media,
        inspectionCursors: cursors,
        async purgeExpired({ limit }: { limit: number }) {
          const count = Math.min(expired, limit)
          expired -= count
          return count
        },
      }
    },
  }
  const failed = await t.create(overrides)(context())
  assert.deepEqual(failed.diagnostics, ['inspectionFailed'])
  assert.equal(failed.purged, 50)
  assert.equal(version, 0)
  failObservation = false

  const firstPage = await t.create(overrides)(context())
  assert.deepEqual(firstPage.inspection, { pages: 1, observed: 1 })
  assert.equal(firstPage.purged, 10)
  const secondPage = await t.create(overrides)(context())
  assert.deepEqual(secondPage.inspection, { pages: 1, observed: 1 })
  assert.equal(secondPage.purged, 0)
  assert.equal(t.f.inspect().objects.get(marker), undefined)
  assert.equal(t.requests.cos.some(request => request.method === 'DELETE'), false)
  t.f.advance(mediaLimits.orphanGraceMs)
  assert.equal((await t.create(overrides)(context())).cleanup.cleaned, 2)
})

it('仅使用调用 context 的角色凭据，数据库端口收紧截止并接收可取消信号', async () => {
  const t = setup()
  const invoke = t.create()
  assert.equal((await invoke({ time_limit_in_ms: functionTimeoutMs })).status, 'unavailable')
  assert.equal((await invoke({ ...context(), getRemainingTimeInMillis: () => reserveMs })).status, 'budgetExhausted')
  assert.equal(t.requests.open.length, 0)

  let stopAtMs = 0
  let scanSignal: AbortSignal | undefined
  const boundedInvoke = t.create({
    openPersistence(invocation) {
      stopAtMs = invocation.stopAtMs
      return {
        imageReview: {
          ...t.f.store,
          async scanDue(query, budget) {
            assert.equal(query.limit, 50)
            assert.equal(budget?.stopAtMs, stopAtMs)
            assert.ok(budget.signal)
            scanSignal = budget.signal
            return aborts(budget.signal)
          },
        },
        media: t.media,
        purgeExpired: async () => 0,
      }
    },
  })
  const report = await boundedInvoke({ ...context(), getRemainingTimeInMillis: () => reserveMs + 20 })
  assert.equal(report.status, 'budgetExhausted')
  assert.equal(scanSignal?.aborted, true)
  assert.equal(stopAtMs, nowMs + 20)
  assert.deepEqual(report.review.diagnostics, ['maintenanceFailed'])
  assert.equal(t.requests.cos.length, 0)
})

it('页内预算耗尽保留检查点，重放时已观察的对象仍可安全越过', async () => {
  let now = nowMs
  let expireAfterFirst = true
  const run = createMaintenanceRunner(() => now)
  const observed = new Set<string>()
  const keys = [sealedKey('observed-before-deadline'), sealedKey('pending-after-deadline')]
  const terminal = { kind: 'sealed', version: 'fixture-version', marker: null }
  const execute = () => run(now + 1000, async ({ stopAtMs }) => ({
    review: async () => ({ handled: 0, diagnostics: [] }),
    purgeExpired: async () => 0,
    media: {
      cleanupMedia: async () => ({ cleaned: 0, skipped: 0, retry: 0, paused: 0 }),
      async observeUnregisteredObject(key) {
        const found = !observed.has(key)
        observed.add(key)
        if (expireAfterFirst) {
          now = stopAtMs
        }
        return found
      },
    },
    inspection: {
      kinds: ['sealed'],
      cursors: {
        read: async () => ({ version: terminal.version, marker: sealedKey('checkpoint') }),
        async advance(input) {
          assert.deepEqual([...observed], keys)
          assert.deepEqual(input, terminal)
          return true
        },
      },
      async listObjects(input) {
        assert.equal(input.marker, sealedKey('checkpoint'))
        return { keys, nextMarker: null }
      },
    },
  }))
  const exhausted = await execute()
  assert.equal(exhausted.status, 'budgetExhausted')
  assert.deepEqual(exhausted.inspection, { pages: 0, observed: 1 })
  assert.deepEqual([...observed], keys.slice(0, 1))
  expireAfterFirst = false
  const replayed = await execute()
  assert.equal(replayed.status, 'completed')
  assert.deepEqual(replayed.inspection, { pages: 1, observed: 1 })
})
