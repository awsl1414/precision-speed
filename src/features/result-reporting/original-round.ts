import type { MeasurementGeneration, MeasurementRun, QualifiedCompletion, ReportingBinding, ReportingCredential, ReportingFailureKind, ReportingPorts, ReportingRound, ReportingScope, ReportingStatus, SaveBody, SaveOperation, SaveReceipt, ScopedResponse, Summary } from './contracts.ts'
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
    // 会话被作废过（退出/换号/401/凭证刷新）。只作信号，不当作放弃本轮的理由。
    let invalidated = false

    /**
     * 放弃本轮上报。
     *
     * 带 `reason` 的调用点必须真的「无法上报」，因为分类会直接变成结果区的用户文案；
     * 用户主动取消（`cancel`）与测量本身不合格不传原因，那两种情况没有可执行的下一步。
     * 先记原因再清状态：`state` 回到 `local-only` 之后调用方就读不到本轮上下文了。
     */
    function abandonReporting(reason?: { readonly kind: ReportingFailureKind, readonly stage: 'authorization' | 'outbound' }) {
      if (reason) {
        // 直接交给端口，不用 `tryRead` 包住：`recordFailure` 是端口契约的必需方法，
        // 吞掉异常会把装配漏接掩盖成「没有原因」，正是这次要消除的现象。
        ports.recordFailure(reason.kind, reason.stage)
      }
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
      // 「身份不再匹配」要按用户能执行的下一步分开说，否则会被告知一件没发生的事：
      // - 同一个成员身份被换成另一个成员（真换号）→ `scope-mismatch`，下一步是切回原账号；
      // - 登录状态本身变了（游客→成员、成员→游客，或重新登录）→ `session-renewed`，下一步是重新测速。
      // 实测过的误判：本轮以游客起测、用户测完才登录，`subjectKind` 从 guest 变成 member，
      // 旧代码把它记成「测速过程中切换了账号」——他没有换号，只是刚登录。
      if (current !== undefined && !sameBinding(original, current)) {
        abandonReporting(original.subjectKind === current.subjectKind
          ? { kind: 'scope-mismatch', stage: 'authorization' }
          : { kind: 'session-renewed', stage: 'authorization' })
        return
      }
      if (!binding || !current) {
        // 身份已经读不出来。端口通常在 `readBinding` 里记过更具体的原因（未登录、无出口等），
        // 此时不覆盖；只有「本轮被作废过、端口却没留下任何原因」才补 `session-renewed`，
        // 否则这条路径又一次变成「没有回执也没有原因」。
        abandonReporting(invalidated && ports.readFailure() === undefined
          ? { kind: 'session-renewed', stage: 'authorization' }
          : undefined)
        return
      }
      // 走到这里主体与起测时一致，只可能差在会话代次。代次变化（重新登录、凭证刷新）
      // **不再作废本轮**：成绩本来就属于同一个人，登录态刷新不该让一轮读数白测。
      // 出站用当前凭证（`resolveCredential` 会按捕获的绑定重新解析），归属仍按捕获的绑定核，
      // 所以迟到的响应不会落到别的主体上。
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
        abandonReporting({ kind: 'out-of-window', stage: 'outbound' })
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
      if (kind === 'save' && (!isSaveBody(saveBody) || !registered(original, saveBody.summary))) {
        abandonReporting({ kind: 'not-registered', stage: 'outbound' })
        return
      }
      if (stillInWindow(kind) === undefined) {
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
          if (!sameBindingScope(original, credential.scope)) {
            abandonReporting({ kind: 'scope-mismatch', stage: 'authorization' })
            return false
          }
          if (kind === 'save' && !registered(original, saveBody.summary)) {
            abandonReporting({ kind: 'not-registered', stage: 'outbound' })
            return false
          }
          const sentAt = stillInWindow(kind)
          if (sentAt === undefined) {
            return false
          }
          // 凭证必须在本轮窗口内有效：过期凭证出站只会被 Hub 401 掉。
          if (sentAt >= credential.credentialExpiresAtMs) {
            abandonReporting({ kind: 'credential-expired', stage: 'authorization' })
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
        // 请求没被端口放行发出。`authorizeSend` 里能分类的情形（作用域不符、未登记、超窗、
        // 凭证过期）已经记过原因；只有端口在授权回调之外拒绝（出口缺失、内核关停）时
        // 才什么都没记，这里补一个出站兜底，避免又一次「没有回执也没有原因」。
        abandonReporting(ports.readFailure() === undefined
          ? { kind: 'unavailable', stage: 'outbound' }
          : undefined)
        return
      }
      const receivedAt = stillInWindow('receipt')
      if (receivedAt === undefined) {
        return
      }
      const status = tryRead(() => response && sameBindingScope(original, response.scope) ? response.status : undefined)
      if (status === 401 || status === 403) {
        // 401 是凭证被宿主拒绝；403 是同一凭证下的主体与目标不符。两者给用户的下一步不同。
        abandonReporting(status === 401
          ? { kind: 'credential-expired', stage: 'authorization' }
          : { kind: 'scope-mismatch', stage: 'authorization' })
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
        // `!original` 与 `at === undefined` 的原因已由 `recheck()` 写过，这里不重复改写刚发生的结论。
        if (!original || at === undefined) {
          return
        }
        abandonReporting({ kind: 'out-of-window', stage: 'outbound' })
        return
      }
      submitEnd = summary.completedAtMs + original.policy.maxSubmitAgeMs
      if (at >= submitEnd) {
        abandonReporting({ kind: 'out-of-window', stage: 'outbound' })
        return
      }
      if (!registered(original, summary)) {
        abandonReporting({ kind: 'not-registered', stage: 'outbound' })
        return
      }
      // Hub 合同接受 `{ summary, intent }`；测速结束的自动上报固定用 `auto`，
      // 只受部署开关约束，用户在历史里手动上传才用 `explicit`。
      body = Object.freeze({ summary, intent: 'auto' as const })
      state = { kind: 'ready' }
    }

    if (!isUuidV4(roundId)) {
      // 没有可用轮次 id：要么起测时连身份都没读到（时钟不可用），要么随机池当时为空。
      // 没登录那种情况由 `readBinding` 给出更具体的分类，不归到这里。
      abandonReporting({ kind: 'uuid-unavailable', stage: 'authorization' })
    }
    else if (capturedEpoch !== authorizationEpoch) {
      // 起测到判定之间身份被作废（重新登录、401 刷新）：主体未必变了，不能记成换号。
      abandonReporting({ kind: 'session-renewed', stage: 'authorization' })
    }
    else {
      recheck()
    }
    stopPrevious = cancel
    // 会话作废（退出、换号、401、凭证刷新）不再当场放弃本轮：
    // 作废本身分不清「同一账号换了张凭证」与「真的换了人」，当场放弃会把前者也一起丢掉。
    // 改为只标记，由 `recheck()` 在完成时按捕获的绑定重新判定归属：
    // 主体仍一致就照常保存（B1），主体变了才放弃并记分类。
    invalidateActive = () => {
      invalidated = true
    }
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
          // `sendEnd` 取凭证到期与提交窗的较早值，所以超窗原因要看它落在哪一边：
          // 凭证先到期是「凭证过期」，提交窗先到期是「已过提交窗」。混成一句会让用户
          // 在只是测晚了的情况下去重新登录。
          abandonReporting({
            kind: sendEnd === submitEnd ? 'out-of-window' : 'credential-expired',
            stage: 'outbound',
          })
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
