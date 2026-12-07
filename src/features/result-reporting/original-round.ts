import type { MeasurementGeneration, MeasurementRun, QualifiedCompletion, ReportingBinding, ReportingCredential, ReportingPorts, ReportingRound, ReportingScope, ReportingStatus, SaveBody, SaveOperation, SaveReceipt, ScopedResponse, Summary } from './contracts.ts'
import { isSaveBody } from './contracts.ts'

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && value.length === 36 && uuidV4.test(value)
}

function isWireId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\w.-]/.test(value)
}

function isOpaqueValue(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInteger(value: number): boolean {
  return isTime(value) && value > 0
}

function tryRead<T>(read: () => T): T | undefined {
  try {
    return read()
  }
  catch {
    return undefined
  }
}

/** 身份绑定相等：只比身份，不比政策窗与凭证。 */
function sameBinding(a: ReportingBinding, b: ReportingBinding): boolean {
  return a.deployment === b.deployment && a.apiTarget === b.apiTarget && a.appId === b.appId
    && a.subjectKind === b.subjectKind && a.subjectId === b.subjectId
}

/** 出站凭证必须属于本轮绑定的身份：成员轮不能借游客凭证出站，反之亦然。 */
function sameBindingScope(binding: ReportingBinding, scope: ReportingScope): boolean {
  return binding.deployment === scope.deployment && binding.apiTarget === scope.apiTarget
    && binding.appId === scope.appId && binding.subjectKind === scope.subjectKind
    && binding.subjectId === scope.subjectId
}

/**
 * 起测时只捕获身份绑定：它只需要身份，不需要凭证，所以不会因为「凭证还没到手」失败。
 * 凭证在提交时由 `ports.resolveCredential` 按同一份绑定解析。
 */
function captureBinding(ports: ReportingPorts): ReportingBinding | undefined {
  const binding = ports.readBinding()
  if (!binding
    || !binding.deployment || !binding.apiTarget || !binding.appId || !binding.subjectId
    || (binding.subjectKind !== 'guest' && binding.subjectKind !== 'member')
    || !isPositiveInteger(binding.policy.maxSubmitAgeMs) || !isPositiveInteger(binding.policy.receiptWindowMs)) {
    return
  }
  return Object.freeze({
    deployment: binding.deployment,
    apiTarget: binding.apiTarget,
    appId: binding.appId,
    subjectKind: binding.subjectKind,
    subjectId: binding.subjectId,
    policy: Object.freeze({ ...binding.policy }),
  })
}

function bps(reading: QualifiedCompletion['download']): number {
  return isPositiveInteger(reading.bytes) && Number.isFinite(reading.elapsedMs) && reading.elapsedMs > 0
    ? Math.round(reading.bytes * 8000 / reading.elapsedMs)
    : 0
}

function makeSummary(fact: QualifiedCompletion, generation: MeasurementGeneration): Summary | undefined {
  if (fact.generation !== generation || !isWireId(fact.nodeId) || !isWireId(fact.methodId) || !isTime(fact.completedAtMs)
    || !Number.isFinite(fact.latencyMs) || fact.latencyMs < 0) {
    return
  }
  const downloadBps = bps(fact.download)
  const uploadBps = bps(fact.upload)
  const latencyMs = Math.round(fact.latencyMs)
  if (!isPositiveInteger(downloadBps) || !isPositiveInteger(uploadBps) || !isTime(latencyMs)) {
    return
  }
  return Object.freeze({ nodeId: fact.nodeId, methodId: fact.methodId, completedAtMs: fact.completedAtMs, downloadBps, uploadBps, latencyMs })
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseReceipt(body: unknown, roundId: string, now: number): SaveReceipt | undefined {
  if (!record(body) || body.action !== 'save' || body.key !== roundId || body.outcome !== 'applied'
    || !isTime(body.appliedAtMs) || !record(body.result)) {
    return
  }
  const { resultId, resultRevision, retainedUntilMs, comparisonKey } = body.result
  if (!isUuidV4(resultId) || !isWireId(resultRevision) || !isTime(retainedUntilMs) || retainedUntilMs <= now
    || retainedUntilMs <= body.appliedAtMs || !isOpaqueValue(comparisonKey)) {
    return
  }
  return Object.freeze({ resultId, resultRevision, retainedUntilMs, comparisonKey })
}

// Hub 在部署关闭远端成绩保存时返回 `{outcome:"disabled"}`：本轮未写入，不能当作已保存。
function parseDisabled(body: unknown): boolean {
  return record(body) && body.outcome === 'disabled' && Object.keys(body).length === 1
}

export function createOriginalRoundReporting(ports: ReportingPorts) {
  let stopPrevious: (() => void) | undefined
  let invalidateActive: (() => void) | undefined
  let lastNow = 0
  let authorizationEpoch = 0

  const now = () => {
    const reading = tryRead(ports.now)
    if (!isTime(reading) || reading < lastNow) {
      return
    }
    lastNow = reading
    return reading
  }

  function startRound(): ReportingRound {
    stopPrevious?.()
    const capturedEpoch = authorizationEpoch
    const generation: MeasurementGeneration = Object.freeze({ purpose: 'original-result-round' })
    const startedAtMs = now()
    // 起测只捕获身份绑定：凭证在提交时解析，测速不为签发让路。
    let binding = startedAtMs === undefined ? undefined : tryRead(() => captureBinding(ports))
    const roundId = binding ? tryRead(ports.createSecureUuidV4) : undefined
    let cancelled = false
    let run: MeasurementRun | undefined
    let body: SaveBody | undefined
    let submitEnd = 0
    let receiptEnd = 0
    // 已在途的保存在凭证到期时放弃：没有这个截止，`sending` 会一直停在「发送中」。
    let sendEnd = 0
    let state: ReportingStatus = { kind: 'local-only' }

    function abandonReporting() {
      binding = undefined
      body = undefined
      state = { kind: 'local-only' }
    }

    function cancel() {
      if (cancelled) {
        return
      }
      cancelled = true
      abandonReporting()
      tryRead(() => run?.cancel())
    }

    function recheck(): number | undefined {
      const original = binding
      if (!original) {
        return
      }
      const at = now()
      const current = at === undefined ? undefined : tryRead(() => captureBinding(ports))
      if (!binding || capturedEpoch !== authorizationEpoch || !current || !sameBinding(original, current)) {
        abandonReporting()
        return
      }
      return at
    }

    function registered(target: ReportingBinding, summary: Summary): boolean {
      return tryRead(() => {
        const entry = ports.readSaveRegistration(target, summary.nodeId, summary.methodId)
        return entry !== undefined && isPositiveInteger(entry.maxDownloadBps) && isPositiveInteger(entry.maxUploadBps)
          && isTime(entry.maxLatencyMs) && summary.downloadBps <= entry.maxDownloadBps
          && summary.uploadBps <= entry.maxUploadBps && summary.latencyMs <= entry.maxLatencyMs
      }) === true
    }

    function stillInWindow(kind: 'save' | 'receipt'): number | undefined {
      const at = recheck()
      if (at === undefined || at >= (kind === 'save' ? submitEnd : receiptEnd)) {
        abandonReporting()
        return
      }
      return at
    }

    async function request(kind: 'save' | 'receipt') {
      const original = binding
      if (state.kind !== (kind === 'save' ? 'ready' : 'pending') || !original || !body || !isUuidV4(roundId)) {
        return
      }
      const saveBody = body
      // 发送前再核一次正文形状：旧版带 consentRevision 的正文在这里被挡下，绝不出站。
      if ((kind === 'save' && (!isSaveBody(saveBody) || !registered(original, saveBody.summary))) || stillInWindow(kind) === undefined) {
        abandonReporting()
        return
      }
      state = { kind: kind === 'save' ? 'sending' : 'checking' }
      let sent = false
      const operation: SaveOperation = Object.freeze({
        binding: original,
        roundId,
        // 等待签发不得越过本轮窗口：提交窗与查证窗各自到期即停。
        deadlineMs: kind === 'save' ? submitEnd : receiptEnd,
        authorizeSend(credential: ReportingCredential) {
          if (sent || state.kind !== (kind === 'save' ? 'sending' : 'checking')) {
            return false
          }
          if (!sameBindingScope(original, credential.scope)
            || (kind === 'save' && !registered(original, saveBody.summary))) {
            abandonReporting()
            return false
          }
          const sentAt = stillInWindow(kind)
          if (sentAt === undefined) {
            return false
          }
          // 凭证必须在本轮窗口内有效：过期凭证出站只会被 Hub 401 掉。
          if (sentAt >= credential.credentialExpiresAtMs) {
            abandonReporting()
            return false
          }
          if (kind === 'save') {
            sendEnd = Math.min(credential.credentialExpiresAtMs, submitEnd)
            receiptEnd = Math.min(credential.credentialExpiresAtMs, sentAt + original.policy.receiptWindowMs)
          }
          sent = true
          return true
        },
      })
      let response: ScopedResponse | undefined
      try {
        response = kind === 'save' ? await ports.save(operation, saveBody) : await ports.readSaveReceipt(operation)
      }
      catch {
        response = undefined
      }
      if (!sent) {
        abandonReporting()
        return
      }
      const receivedAt = stillInWindow('receipt')
      if (receivedAt === undefined) {
        return
      }
      const status = tryRead(() => response && sameBindingScope(original, response.scope) ? response.status : undefined)
      if (status === 401 || status === 403) {
        abandonReporting()
        return
      }
      // 远端未开启成绩保存时 Hub 以 200 返回 disabled，并且本轮没有写入；这不是已保存回执，也不进入待核。
      if (kind === 'save' && status === 200 && tryRead(() => parseDisabled(response?.body))) {
        body = undefined
        state = { kind: 'disabled' }
        return
      }
      const success = status === 200 || (kind === 'save' && status === 201)
      const receipt = success ? tryRead(() => parseReceipt(response?.body, roundId, receivedAt)) : undefined
      state = receipt ? { kind: 'confirmed', binding: original, roundId, receipt } : { kind: 'pending' }
    }

    function prepareSave(summary: Summary) {
      const at = recheck()
      const original = binding
      if (!original || at === undefined || startedAtMs === undefined || summary.completedAtMs < startedAtMs
        || summary.completedAtMs > at) {
        return
      }
      submitEnd = summary.completedAtMs + original.policy.maxSubmitAgeMs
      if (at >= submitEnd || !registered(original, summary)) {
        return
      }
      // Hub 合同接受 `{ summary, intent }`；测速结束的自动上报固定用 `auto`，
      // 只受部署开关约束，用户在历史里手动上传才用 `explicit`。
      body = Object.freeze({ summary, intent: 'auto' as const })
      state = { kind: 'ready' }
    }

    if (!isUuidV4(roundId) || capturedEpoch !== authorizationEpoch) {
      abandonReporting()
    }
    else {
      recheck()
    }
    stopPrevious = cancel
    invalidateActive = abandonReporting
    run = tryRead(() => ports.startMeasurement(generation, () => recheck() === undefined ? undefined : binding))
    const localResult = (async () => {
      try {
        const fact = await run?.result
        const summary = !cancelled && fact?.kind === 'qualified' ? makeSummary(fact, generation) : undefined
        if (summary) {
          prepareSave(summary)
        }
        if (!body) {
          abandonReporting()
        }
        return summary
      }
      catch {
        abandonReporting()
        return undefined
      }
    })()

    return { localResult, cancel, status() {
      if (state.kind === 'ready') {
        stillInWindow('save')
      }
      else if (state.kind === 'pending' || state.kind === 'checking') {
        stillInWindow('receipt')
      }
      else if (state.kind === 'confirmed') {
        const at = recheck()
        if (state.kind === 'confirmed' && at !== undefined && at >= state.receipt.retainedUntilMs) {
          abandonReporting()
        }
      }
      else if (state.kind === 'sending') {
        const at = recheck()
        if (at !== undefined && at >= sendEnd) {
          abandonReporting()
        }
      }
      else if (state.kind === 'disabled') {
        recheck()
      }
      return { ...state }
    }, dispatch: () => request('save'), checkReceipt: () => request('receipt') }
  }

  return {
    startRound,
    invalidateAuthorization() {
      authorizationEpoch++
      invalidateActive?.()
    },
  }
}
