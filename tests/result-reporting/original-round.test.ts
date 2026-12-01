/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { MeasurementGeneration, QualifiedCompletion, ReportingAuthorization, ReportingPorts, SaveBody, SaveOperation, ScopedResponse } from '../../src/features/result-reporting/contracts.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { it } from 'node:test'
import { createOriginalRoundReporting } from '../../src/features/result-reporting/original-round.ts'
import { measureCandidate } from '../../src/features/speed-test/candidate-measurement.ts'
import { parseCandidateDtoV1 } from '../../src/platform/speed-test/candidate-dto-v1.ts'

const path = process.env.PS_CANDIDATE_FIXTURE
assert.ok(path, 'Set PS_CANDIDATE_FIXTURE to the reconciled fixture-v1.json path')
const bytes = readFileSync(path)
assert.equal(createHash('sha256').update(bytes).digest('hex'), '056e45b9bf21eeffe63edbfe812ce5893942850945821bc16d31ee3a29cc609b')
const fixture = JSON.parse(bytes.toString('utf8'))
const { save, fixturePolicy, roundId, actionKey: resultId } = fixture.score
const { completion } = fixture.candidate
const { measurementRound, snapshotVersion, endpointFingerprint } = completion
const identity = { measurementRound, snapshotVersion, endpointFingerprint }
const initialMs = save.summary.completedAtMs - 2000
const dto = parseCandidateDtoV1(new TextEncoder().encode(JSON.stringify(fixture.candidate.response)).buffer)
if (!dto) {
  throw new Error('invalid candidate fixture')
}
const [station] = dto.candidates
if (!station) {
  throw new Error('missing candidate fixture')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const result = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { result, resolve, reject }
}

function harness(options: Partial<ReportingPorts> = {}) {
  let now = initialMs
  let auth: ReportingAuthorization | undefined = {
    scope: { deployment: 'fixture', apiTarget: 'fixture-target', appId: fixture.apps.a.id, subjectKind: 'guest', subjectId: 'A', credentialInstance: {}, continuity: {} },
    credentialExpiresAtMs: initialMs + fixturePolicy.guestTtlMs,
    consent: { revision: save.consentRevision, noticeVersion: fixturePolicy.noticeVersion, grantedAtMs: fixturePolicy.grantedAtMs, expiresAtMs: fixturePolicy.policyEndsAtMs },
    policy: { noticeVersion: fixturePolicy.noticeVersion, expiresAtMs: fixturePolicy.policyEndsAtMs, maxSubmitAgeMs: fixturePolicy.maxSubmitAgeMs, receiptWindowMs: fixturePolicy.receiptTtlMs },
  }
  const original = auth
  const response = deferred<ScopedResponse>()
  const writes: { operation: SaveOperation, body: SaveBody }[] = []
  const reads: SaveOperation[] = []
  let readBody: unknown = { action: 'save', key: roundId, outcome: 'unresolved' }
  let readStatus = 200
  const receipt = { action: 'save', key: roundId, outcome: 'applied', appliedAtMs: save.summary.completedAtMs, result: {
    resultId,
    revision: 'fixture-result-1',
    retainedUntilMs: save.summary.completedAtMs + fixturePolicy.retentionMs,
    comparisonKey: 'fixture-comparison-key',
  } }
  const fact = (generation: MeasurementGeneration) => ({
    kind: 'qualified' as const,
    generation,
    nodeId: save.summary.nodeId,
    methodId: save.summary.methodId,
    completedAtMs: save.summary.completedAtMs,
    download: { bytes: 1250000, elapsedMs: 1000 },
    upload: { bytes: 500000, elapsedMs: 1000 },
    latencyMs: 27.5,
    rawIp: 'do not send',
  })
  const reporter = createOriginalRoundReporting({
    now: () => now,
    readAuthorization: () => auth,
    createSecureUuidV4: () => roundId,
    readSaveRegistration: () => fixturePolicy,
    startMeasurement(generation) {
      now = save.summary.completedAtMs
      return { result: Promise.resolve(fact(generation)), cancel() {} }
    },
    async save(operation, body) {
      if (!auth || !operation.authorizeSend(auth.scope)) {
        throw new Error('blocked')
      }
      writes.push({ operation, body })
      return response.result
    },
    async readSaveReceipt(operation) {
      if (!auth || !operation.authorizeSend(auth.scope)) {
        throw new Error('blocked')
      }
      reads.push(operation)
      return { scope: auth.scope, status: readStatus, body: readBody }
    },
    ...options,
  })
  return { ...reporter, original, fact, receipt, response, writes, reads, setAuthorization: (next?: ReportingAuthorization) => auth = next, setNow: (next: number) => now = next, receiptRead: (status: number, body?: unknown) => {
    readStatus = status
    readBody = body
  } }
}

it('N05: only the measurement core’s same-station complete outcome can produce a save', async () => {
  const download = { ...completion.download, ...identity, direction: 'download' }
  const upload = { ...completion.upload, ...identity, direction: 'upload' }
  const badPairs = [
    [{ ...download, validEnd: false }, upload],
    [download, { ...upload, serverReceivedBytes: undefined }],
    [download, { ...upload, validEnd: false }],
    [download, { ...upload, ackRound: 'wrong' }],
    [{ ...download, snapshotVersion: 'wrong' }, upload],
    [download, { ...upload, endpointFingerprint: 'wrong-station' }],
    [{ ...download, effectiveBytes: station.budget.downloadMaxBytes + 1 }, upload],
    [download, { ...upload, serverReceivedBytes: station.budget.uploadMaxBytes + 1 }],
    [{ kind: 'handshake' }, { kind: 'send-success' }],
    [{ ...download, effectiveBytes: 8, validEnd: false }, upload],
  ]
  for (const deadline of [false, true]) {
    for (const [d, u] of deadline ? [[download, upload]] : [[download, upload], ...badPairs]) {
      let elapsed = 0
      const operation = (value: unknown) => ({ result: Promise.resolve(value), cancel() {} })
      const h = harness({ startMeasurement(generation) {
        const job = measureCandidate({
          batch: { candidates: dto.candidates, measurementRound, snapshotVersion, deadlineMs: deadline ? 2000 : 30_000 },
          candidateId: station.id,
          clock: { now: () => elapsed, schedule: () => () => {} },
          profile: 'wifi',
          adapterFor: () => ({ authorize: () => endpointFingerprint, open: () => ({
            close() {},
            download() {
              elapsed += 1100
              return operation(d)
            },
            upload() {
              elapsed += 900
              return operation(u)
            },
          }) }),
        })
        return { cancel: job.cancel, result: job.result.then((outcome) => {
          h.setNow(initialMs + elapsed)
          return outcome.kind === 'complete' ? { ...h.fact(generation), download: outcome.download, upload: outcome.upload } : { kind: 'not-qualified' }
        }) }
      } })
      const round = h.startRound()
      const local = await round.localResult
      if (!deadline && d === download && u === upload) {
        assert.equal(local?.downloadBps, 512000)
        assert.equal(local?.uploadBps, 1024000)
        h.response.resolve({ scope: h.original.scope, status: 201, body: h.receipt })
        await round.dispatch()
        assert.equal(round.status().kind, 'confirmed')
      }
      else {
        assert.equal(local, undefined)
        await round.dispatch()
        assert.equal(h.writes.length, 0)
      }
    }
  }
})

it('S01: frozen allowlisted SaveBody, original key, one PUT even with duplicate invocations', async () => {
  const h = harness()
  const round = h.startRound()
  assert.deepEqual(await round.localResult, save.summary)
  assert.equal(round.status().kind, 'ready')
  const writing = round.dispatch()
  await Promise.all([round.dispatch(), round.dispatch(), round.checkReceipt()])
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0]?.operation.roundId, roundId)
  assert.deepEqual(h.writes[0]?.body, save)
  assert.ok(Object.isFrozen(h.writes[0]?.body.summary))
  assert.equal(h.writes[0]?.operation.authorizeSend(h.original.scope), false)
  h.response.resolve({ scope: h.original.scope, status: 201, body: { ...h.receipt, compatible: true } })
  await writing
  assert.deepEqual(round.status(), { kind: 'confirmed', scope: h.original.scope, roundId, receipt: h.receipt.result })
  await round.dispatch()
  assert.equal(h.writes.length, 1)
})

it('S01: missing or late authorization, old revision, withdrawal and regrant never backfill', async () => {
  for (const change of ['missing', 'late', 'old-revision', 'notice', 'grant-in-future', 'withdraw']) {
    const h = harness()
    if (change === 'missing' || change === 'late') {
      h.setAuthorization()
    }
    if (change === 'grant-in-future') {
      h.setAuthorization({ ...h.original, consent: { ...h.original.consent, grantedAtMs: initialMs + 1 } })
    }
    const round = h.startRound()
    if (change === 'late') {
      h.setAuthorization(h.original)
    }
    if (change === 'old-revision' || change === 'notice' || change === 'withdraw') {
      if (change === 'withdraw') {
        h.invalidateAuthorization()
      }
      h.setAuthorization({ ...h.original, consent: { ...h.original.consent, revision: change === 'notice' ? h.original.consent.revision : 'grant-2', noticeVersion: change === 'notice' ? 'new-notice' : h.original.consent.noticeVersion } })
    }
    assert.deepEqual(await round.localResult, save.summary, change)
    await round.dispatch()
    assert.equal(round.status().kind, 'local-only', change)
    assert.equal(h.writes.length, 0, change)
  }
})

it('S01: malformed random ID, absent reporting registration and all exact expiry bounds fail closed', async () => {
  for (const change of ['random', 'unregistered', 'registration-limit', 'start', 'consent', 'credential', 'policy', 'submit', 'receipt']) {
    const h = harness({
      ...(change === 'random' ? { createSecureUuidV4: () => 'broken' } : {}),
      ...(change === 'unregistered' ? { readSaveRegistration: () => undefined } : {}),
      ...(change === 'registration-limit' ? { readSaveRegistration: () => ({ ...fixturePolicy, maxUploadBps: 1 }) } : {}),
    })
    const end = save.summary.completedAtMs
    h.setAuthorization({ ...h.original, credentialExpiresAtMs: change === 'credential' ? end : h.original.credentialExpiresAtMs, consent: { ...h.original.consent, expiresAtMs: change === 'start' ? initialMs : change === 'consent' ? end : h.original.consent.expiresAtMs }, policy: { ...h.original.policy, expiresAtMs: change === 'policy' ? end : h.original.policy.expiresAtMs } })
    const round = h.startRound()
    assert.deepEqual(await round.localResult, save.summary, change)
    if (change === 'submit') {
      h.setNow(end + fixturePolicy.maxSubmitAgeMs)
    }
    const writing = round.dispatch()
    if (change === 'receipt') {
      h.setNow(end + fixturePolicy.receiptTtlMs)
    }
    h.response.resolve({ scope: h.original.scope, status: 201, body: h.receipt })
    await writing
    assert.equal(round.status().kind, 'local-only', change)
    assert.equal(h.writes.length, change === 'receipt' ? 1 : 0, change)
  }
})

it('S02: original request not delivered vs receipt lost; 404 and unresolved are not evidence of absence', async () => {
  for (const committed of [false, true]) {
    const h = harness()
    const round = h.startRound()
    assert.deepEqual(await round.localResult, save.summary)
    const writing = round.dispatch()
    h.response.reject(new Error(committed ? 'receipt lost after commit' : 'request was not delivered'))
    await writing
    assert.equal(round.status().kind, 'pending')
    for (const status of [404, 200]) {
      h.receiptRead(status, { action: 'save', key: roundId, outcome: 'unresolved' })
      await round.checkReceipt()
      assert.equal(round.status().kind, 'pending')
    }
    if (committed) {
      h.receiptRead(200, h.receipt)
      await round.checkReceipt()
      assert.equal(round.status().kind, 'confirmed')
    }
    for (const query of h.reads) {
      assert.equal(query.roundId, roundId)
      assert.deepEqual(query.scope, h.original.scope)
    }
    await round.dispatch()
    assert.equal(h.writes.length, 1)
  }
})

it('S02: switch or cancellation fences A’s original key and stale reply under both outcomes', async () => {
  for (const kind of ['guest-member', 'member-member', 'app', 'deployment', 'target', 'credential', 'away-back', 'withdraw', 'cancel']) {
    for (const committed of [false, true]) {
      const h = harness()
      const a = { ...h.original, scope: { ...h.original.scope, subjectKind: kind === 'member-member' ? 'member' as const : 'guest' as const } }
      h.setAuthorization(a)
      const round = h.startRound()
      assert.deepEqual(await round.localResult, save.summary)
      const writing = round.dispatch()
      if (kind === 'withdraw') {
        h.invalidateAuthorization()
      }
      else if (kind === 'cancel') {
        round.cancel()
      }
      else {
        h.setAuthorization({ ...a, scope: { ...a.scope, ...(kind === 'guest-member' ? { subjectKind: 'member', subjectId: 'B' } : {}), ...(kind === 'member-member' ? { subjectId: 'B' } : {}), ...(kind === 'app' ? { appId: fixture.apps.b.id } : {}), ...(kind === 'deployment' ? { deployment: 'other' } : {}), ...(kind === 'target' ? { apiTarget: 'other' } : {}), ...(kind === 'credential' ? { credentialInstance: {} } : {}), ...(kind === 'away-back' ? { continuity: {} } : {}) } })
      }
      h.response.resolve({ scope: a.scope, status: committed ? 201 : 503, body: committed ? h.receipt : null })
      await writing
      assert.equal(round.status().kind, 'local-only', kind)
      h.setAuthorization(a)
      await round.checkReceipt()
      await round.dispatch()
      assert.equal(h.reads.length, 0, kind)
      assert.equal(h.writes.length, 1, kind)
    }
  }
})

it('S02: a new authorized member round uses only its own key even when the previous write finished', async () => {
  const freshKey = 'd0000000-0000-4000-8000-000000000003'
  const keys = [roundId, freshKey]
  const h = harness({ createSecureUuidV4: () => keys.shift() })
  const a = h.startRound()
  await a.localResult
  const writing = a.dispatch()
  const member = { ...h.original, scope: { ...h.original.scope, subjectKind: 'member' as const, subjectId: 'B', credentialInstance: {}, continuity: {} }, consent: { ...h.original.consent, revision: 'member-1' } }
  h.setAuthorization(member)
  const b = h.startRound()
  assert.deepEqual(await b.localResult, save.summary)
  const writingB = b.dispatch()
  h.response.resolve({ scope: h.original.scope, status: 201, body: h.receipt })
  await Promise.all([writing, writingB])
  assert.deepEqual(h.writes.map(({ operation, body }) => [operation.scope.subjectId, operation.roundId, body.consentRevision]), [['A', roundId, save.consentRevision], ['B', freshKey, 'member-1']])
  assert.equal(a.status().kind, 'local-only')
  assert.equal(b.status().kind, 'pending')
  h.receiptRead(200, { ...h.receipt, key: freshKey })
  await b.checkReceipt()
  assert.equal(b.status().kind, 'confirmed')
})

it('S02: queued transport must recheck exact credential at egress; fake success without egress is ignored', async () => {
  const queue = deferred<void>()
  let calls = 0
  const h = harness({ async save(operation) {
    await queue.result
    if (operation.authorizeSend({ ...h.original.scope, credentialInstance: {} })) {
      calls++
    }
    return { scope: h.original.scope, status: 201, body: h.receipt }
  } })
  const round = h.startRound()
  assert.deepEqual(await round.localResult, save.summary)
  const writing = round.dispatch()
  queue.resolve()
  await writing
  assert.equal(calls, 0)
  assert.equal(round.status().kind, 'local-only')
})

it('S02: withdrawal during receipt lookup fences even a successful original reply', async () => {
  const read = deferred<ScopedResponse>()
  const h = harness({ async readSaveReceipt(operation) {
    assert.ok(operation.authorizeSend(h.original.scope))
    return read.result
  } })
  const round = h.startRound()
  assert.deepEqual(await round.localResult, save.summary)
  const writing = round.dispatch()
  h.response.reject(new Error('lost'))
  await writing
  const checking = round.checkReceipt()
  h.invalidateAuthorization()
  h.setAuthorization({ ...h.original, consent: { ...h.original.consent, revision: 'new-grant' } })
  read.resolve({ scope: h.original.scope, status: 200, body: h.receipt })
  await checking
  assert.equal(round.status().kind, 'local-only')
  assert.equal((await round.localResult)?.uploadBps, save.summary.uploadBps)
})

it('S02: wrong scope, wrong key, redacted, expired and malformed applied receipts stay pending', async () => {
  for (const bad of ['scope', 'key', 'redacted', 'expired', 'version', 'comparison', 'action']) {
    const h = harness()
    const round = h.startRound()
    await round.localResult
    h.response.resolve({ scope: { ...h.original.scope, ...(bad === 'scope' ? { appId: fixture.apps.b.id } : {}) }, status: 201, body: {
      ...h.receipt,
      ...(bad === 'key' ? { key: resultId } : {}),
      ...(bad === 'action' ? { action: 'claim' } : {}),
      result: bad === 'redacted'
        ? null
        : { ...h.receipt.result, ...(bad === 'expired' ? { retainedUntilMs: save.summary.completedAtMs } : {}), ...(bad === 'version' ? { revision: 1 } : {}), ...(bad === 'comparison' ? { comparisonKey: '' } : {}) },
    } })
    await round.dispatch()
    assert.equal(round.status().kind, 'pending', bad)
  }
})

it('old measurement callback, superseded round and cancel before completion never produce an intent', async () => {
  const jobs: { generation: MeasurementGeneration, pending: ReturnType<typeof deferred<QualifiedCompletion>> }[] = []
  const h = harness({ startMeasurement(generation) {
    const pending = deferred<QualifiedCompletion>()
    jobs.push({ generation, pending })
    return { result: pending.result, cancel() {} }
  } })
  const old = h.startRound()
  const next = h.startRound()
  const [a, b] = jobs
  assert.ok(a && b)
  h.setNow(save.summary.completedAtMs)
  const stale = h.fact(a.generation)
  a.pending.resolve(stale)
  a.pending.resolve(h.fact(b.generation))
  b.pending.resolve(stale)
  for (const round of [old, next]) {
    assert.equal(await round.localResult, undefined)
    await round.dispatch()
  }
  const cancelled = h.startRound()
  cancelled.cancel()
  const c = jobs[2]
  assert.ok(c)
  c.pending.resolve(h.fact(c.generation))
  assert.equal(await cancelled.localResult, undefined)
  assert.equal(h.writes.length, 0)
})
