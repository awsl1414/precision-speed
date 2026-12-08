import type { HistoryPublication, ResultProvenance, SpeedHistoryRecord, SpeedHistoryStorage, V1LocalRecord } from '../../src/features/history/index.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { createSpeedHistory, HISTORY_LIMIT } from '../../src/features/history/index.ts'

function result(id: string, minute: number): SpeedHistoryRecord {
  return {
    id,
    channelId: 'test-channel',
    completedAt: Date.UTC(2026, 5, 15, 12, minute),
    networkType: 'wifi',
    latencyMs: 0,
    downloadMbps: 8,
    uploadMbps: 0.008,
  }
}

function fixture(initial?: unknown) {
  let disk = initial
  let failRead = false
  let failWrite = false
  let writes = 0
  const storage: SpeedHistoryStorage = {
    read() {
      if (failRead) {
        throw new Error('读取失败')
      }
      return disk
    },
    write(records) {
      writes++
      if (failWrite) {
        throw new Error('写入失败')
      }
      disk = structuredClone(records)
    },
  }
  return {
    storage,
    disk: () => disk,
    writes: () => writes,
    setReadFailure: (value: boolean) => {
      failRead = value
    },
    setWriteFailure: (value: boolean) => {
      failWrite = value
    },
  }
}

test('空盘可读取，已有记录按完成时间倒序，损坏条目和重复 ID 不出现在列表', () => {
  const old = result('old', 1)
  const newest = { ...result('newest', 5), networkType: 'unknown' }
  const { storage } = fixture([
    old,
    result('newest', 3),
    { ...old, id: 'invalid-network', networkType: 'offline' },
    { ...old, id: 'invalid-number', downloadMbps: Infinity },
    { ...old, id: 'invalid-date', completedAt: 9e15 },
    { ...old, id: 'invalid-channel', channelId: '' },
    { ...old, id: 'invalid-upload', uploadMbps: -1 },
    null,
    newest,
  ])
  const history = createSpeedHistory(storage)

  assert.deepEqual(createSpeedHistory(fixture().storage).list(), { status: 'ready', value: [] })
  assert.deepEqual(history.list(), { status: 'ready', value: [newest, old] })
  assert.deepEqual(history.getRecord('newest'), { status: 'ready', value: newest })
  assert.deepEqual(history.getRecord('missing'), { status: 'ready', value: null })
})

test('使用一次快照替换写入和淘汰，实例重建后仍只读取最新 100 条', () => {
  const initial = Array.from({ length: HISTORY_LIMIT }, (_, i) => result(String(i), i))
  const memory = fixture(initial)
  const history = createSpeedHistory(memory.storage)
  const recent = result('recent', HISTORY_LIMIT)

  assert.equal(history.saveSuccessfulResult(recent), 'saved')
  const expected = [recent, ...initial.slice(1).reverse()]
  assert.deepEqual(memory.disk(), expected)
  assert.deepEqual(createSpeedHistory(memory.storage).list(), { status: 'ready', value: expected })
  assert.equal(memory.writes(), 1)
  assert.deepEqual(history.getRecord('0'), { status: 'ready', value: null })
  assert.equal(history.saveSuccessfulResult(result('late', -1)), 'outside-limit')
  assert.equal(history.saveSuccessfulResult({ ...recent, downloadMbps: 19 }), 'already-saved')
  assert.equal(memory.writes(), 1)
  assert.deepEqual(history.getRecord(recent.id), { status: 'ready', value: recent })
  assert.equal(history.saveSuccessfulResult({ ...recent, id: 'invalid', latencyMs: Number.NaN }), 'invalid-result')
})

test('新成绩保存并读回节点及口径，旧成绩缺少这些字段时仍可读取', () => {
  const old = result('old', 1)
  const recent = { ...result('new', 2), nodeId: 'node-sh', nodeLabel: '上海', methodId: 'measurement-v2' }
  const memory = fixture([old])
  const history = createSpeedHistory(memory.storage)

  assert.equal(history.saveSuccessfulResult(recent), 'saved')
  assert.deepEqual(memory.disk(), [recent, old])
  assert.deepEqual(createSpeedHistory(memory.storage).list(), { status: 'ready', value: [recent, old] })
})

test('同一完成时间优先保留刚保存的成绩，重读顺序稳定', () => {
  const first = result('first', 5)
  const second = result('second', 5)
  const memory = fixture([first])
  assert.equal(createSpeedHistory(memory.storage).saveSuccessfulResult(second), 'saved')
  assert.deepEqual(createSpeedHistory(memory.storage).list(), { status: 'ready', value: [second, first] })
})

test('写入失败既不暴露未保存的新成绩，也不提前淘汰以前的成绩', () => {
  const initial = Array.from({ length: HISTORY_LIMIT }, (_, i) => result(String(i), i))
  const memory = fixture(initial)
  const history = createSpeedHistory(memory.storage)
  const recent = result('recent', HISTORY_LIMIT)

  memory.setWriteFailure(true)
  assert.equal(history.saveSuccessfulResult(recent), 'write-failed')
  assert.deepEqual(history.getRecord(recent.id), { status: 'ready', value: null })
  assert.deepEqual(history.getRecord('0'), { status: 'ready', value: initial[0] })
  assert.deepEqual(memory.disk(), initial)

  memory.setWriteFailure(false)
  assert.equal(history.saveSuccessfulResult(recent), 'saved')
  assert.deepEqual(history.getRecord(recent.id), { status: 'ready', value: recent })
})

test('读取错误可重试，损坏的快照根节点不会被覆盖', async () => {
  const old = result('old', 1)
  const memory = fixture([old])
  const history = createSpeedHistory(memory.storage)
  memory.setReadFailure(true)
  assert.deepEqual(history.list(), { status: 'read-failed' })
  assert.equal(history.saveSuccessfulResult(result('new', 2)), 'read-failed')
  assert.equal(await history.deleteRecord(old.id, 'local'), 'read-failed')
  assert.equal(memory.writes(), 0)

  memory.setReadFailure(false)
  assert.deepEqual(history.getRecord(old.id), { status: 'ready', value: old })

  const unfamiliar = fixture({ records: [old] })
  assert.equal(createSpeedHistory(unfamiliar.storage).saveSuccessfulResult(result('new', 2)), 'read-failed')
  assert.equal(unfamiliar.writes(), 0)
})

test('本机删除失败时保留成绩，重试落盘后仅通知一次被删的 ID', async () => {
  const old = result('old', 1)
  const recent = result('recent', 2)
  const memory = fixture([old, recent])
  const history = createSpeedHistory(memory.storage)
  const deleted: string[] = []
  history.onDeleted(() => {
    throw new Error('某个页面的订阅处理失败')
  })
  const unsubscribe = history.onDeleted((id) => {
    assert.deepEqual(history.getRecord(id), { status: 'ready', value: null })
    deleted.push(id)
  })

  memory.setWriteFailure(true)
  assert.equal(await history.deleteRecord(old.id, 'local'), 'write-failed')
  assert.deepEqual(deleted, [])
  assert.deepEqual(history.getRecord(old.id), { status: 'ready', value: old })

  memory.setWriteFailure(false)
  assert.equal(await history.deleteRecord(old.id, 'local'), 'deleted')
  assert.equal(await history.deleteRecord(old.id, 'local'), 'not-found')
  assert.deepEqual(deleted, [old.id])

  unsubscribe()
  assert.equal(await history.deleteRecord(recent.id, 'local'), 'deleted')
  assert.deepEqual(deleted, [old.id])
  assert.deepEqual(createSpeedHistory(memory.storage).list(), { status: 'ready', value: [] })
})

test('公开状态变化须重新确认，查状态或撤回失败时保留本机记录', async () => {
  const score = result('score', 1)
  const memory = fixture([score])
  let remote: HistoryPublication | undefined
  let calls = 0
  const history = createSpeedHistory(memory.storage, {
    async read() {
      if (!remote) {
        throw new Error('查询失败')
      }
      return remote
    },
    async withdraw() {
      calls++
      throw new Error('撤回失败')
    },
  })

  assert.equal(await history.deleteRecord(score.id, 'local'), 'publication-read-failed')
  remote = { status: 'published', expiresAt: score.completedAt + 168 * 60 * 60 * 1000 }
  assert.equal(await history.deleteRecord(score.id, 'local'), 'withdraw-confirmation-required')
  assert.equal(calls, 0)
  assert.equal(await history.deleteRecord(score.id, 'withdraw'), 'withdraw-failed')
  assert.equal(calls, 1)
  assert.deepEqual(memory.disk(), [score])

  remote = { status: 'expired', expiresAt: score.completedAt + 168 * 60 * 60 * 1000 }
  assert.equal(await history.deleteRecord(score.id, 'local'), 'deleted')
  assert.equal(calls, 1)
})

test('等待撤回时拒绝同 ID 重复删除并保留并发保存，撤回后本地写入失败可重试', async () => {
  const score = result('score', 1)
  const later = result('later', 2)
  const memory = fixture([score])
  const withdrawn = Promise.withResolvers<void>()
  let isPublic = true
  let calls = 0
  const history = createSpeedHistory(memory.storage, {
    async read() {
      return isPublic ? { status: 'published', expiresAt: score.completedAt + 168 * 60 * 60 * 1000 } : { status: 'withdrawn' }
    },
    async withdraw() {
      calls++
      await withdrawn.promise
      isPublic = false
    },
  })

  const pending = history.deleteRecord(score.id, 'withdraw')
  assert.equal(await history.deleteRecord(score.id, 'withdraw'), 'busy')
  assert.equal(history.saveSuccessfulResult(later), 'saved')
  memory.setWriteFailure(true)
  withdrawn.resolve()
  assert.equal(await pending, 'write-failed')
  assert.deepEqual(memory.disk(), [later, score])

  memory.setWriteFailure(false)
  assert.equal(await history.deleteRecord(score.id, 'withdraw'), 'deleted')
  assert.equal(calls, 1)
  assert.deepEqual(memory.disk(), [later])
})

const COMPLETED_AT = Date.UTC(2026, 5, 15, 13)
const RESULT_ID = '11111111-1111-4111-8111-111111111111'
const SCOPE_KEY = ['fixture-deploy', 'https://hub.example.invalid', '00000000-0000-4000-8000-000000000001', 'member', 'subject-a'].join('\u001F')

function provenance(overrides: Partial<ResultProvenance> = {}): ResultProvenance {
  return {
    resultId: RESULT_ID,
    resultRevision: 'fixture-result-1',
    comparisonKey: 'fixture-comparison-key',
    retainedUntilMs: COMPLETED_AT + 30 * 24 * 60 * 60 * 1000,
    summary: {
      nodeId: 'site-a',
      methodId: 'speedtest-cn-v3',
      completedAtMs: COMPLETED_AT,
      downloadBps: 512_000,
      uploadBps: 1_024_000,
      latencyMs: 19,
    },
    scope: SCOPE_KEY,
    ...overrides,
  }
}

function v1Record(id: string, remote?: ResultProvenance): V1LocalRecord & { readonly id: string } {
  return {
    id,
    source: 'v1-local',
    nodeId: 'site-a',
    nodeLabel: '上海测速节点',
    completedAt: COMPLETED_AT,
    networkType: 'wifi',
    latencyMs: 19,
    downloadMbps: 0.512,
    uploadMbps: 1.024,
    ...(remote ? { remote } : {}),
  }
}

test('带溯源与不带溯源的记录都能往返读出，旧格式记录不受影响', () => {
  const withRemote = v1Record('local-v1-a', provenance())
  const withoutRemote = v1Record('local-v1-b')
  const legacy = result('legacy', 1)
  const memory = fixture([withRemote, withoutRemote, legacy])

  assert.deepEqual(createSpeedHistory(memory.storage).list(), {
    status: 'ready',
    value: [withRemote, withoutRemote, legacy],
  })
  assert.deepEqual(createSpeedHistory(memory.storage).getRecord('local-v1-a'), { status: 'ready', value: withRemote })
  assert.deepEqual(createSpeedHistory(memory.storage).getRecord('local-v1-b'), { status: 'ready', value: withoutRemote })
})

test('附加溯源后重新读出可见，写入失败时原快照不变', () => {
  const record = v1Record('local-v1-c')
  const memory = fixture([record])
  const history = createSpeedHistory(memory.storage)
  const provenanceValue = provenance()

  assert.equal(history.attachProvenance(record.id, provenanceValue), 'attached')
  assert.deepEqual(memory.disk(), [{ ...record, remote: provenanceValue }])
  assert.deepEqual(createSpeedHistory(memory.storage).getRecord(record.id), {
    status: 'ready',
    value: { ...record, remote: provenanceValue },
  })

  const other = v1Record('local-v1-d')
  assert.equal(history.saveSuccessfulResult(other), 'saved')
  const before = structuredClone(memory.disk())
  const writes = memory.writes()
  memory.setWriteFailure(true)
  assert.equal(history.attachProvenance(other.id, provenance({ comparisonKey: 'second-key' })), 'write-failed')
  assert.equal(memory.writes(), writes + 1)
  assert.deepEqual(memory.disk(), before)
  const reread = createSpeedHistory(memory.storage).getRecord(other.id)
  assert.equal(reread.status === 'ready' ? reread.value?.remote : 'read-failed', undefined)
})

test('附加溯源对未知 ID、非 V1 记录与读取失败各有明确结果', () => {
  const record = v1Record('local-v1-e')
  const legacy = result('legacy', 1)
  const memory = fixture([record, legacy])
  const history = createSpeedHistory(memory.storage)
  const writes = memory.writes()

  assert.equal(history.attachProvenance('local-v1-missing', provenance()), 'not-found')
  assert.equal(history.attachProvenance(legacy.id, provenance()), 'not-found')
  assert.equal(memory.writes(), writes)

  memory.setReadFailure(true)
  assert.equal(history.attachProvenance(record.id, provenance()), 'read-failed')
  assert.equal(memory.writes(), writes)
})

test('非法溯源不落盘：完成时刻不符或标识不是 UUID v4 时按写入失败处理', () => {
  const record = v1Record('local-v1-f')
  const memory = fixture([record])
  const history = createSpeedHistory(memory.storage)
  const writes = memory.writes()

  assert.equal(history.attachProvenance(record.id, provenance({ resultId: 'not-a-uuid' })), 'write-failed')
  assert.equal(history.attachProvenance(record.id, provenance({
    summary: { ...provenance().summary, completedAtMs: COMPLETED_AT + 1 },
  })), 'write-failed')
  assert.equal(memory.writes(), writes)

  // 落盘里的坏绑定同样不读入：绑定与成绩对不上时整条记录视为损坏。
  const corrupted = fixture([{ ...record, remote: provenance({ summary: { ...provenance().summary, completedAtMs: COMPLETED_AT - 1 } }) }])
  assert.deepEqual(createSpeedHistory(corrupted.storage).list(), { status: 'ready', value: [] })
})
