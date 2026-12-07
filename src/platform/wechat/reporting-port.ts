import type { OwnResultsScope, OwnResultsSessionPort } from '../../features/history/hub-results-client.ts'
import type { ReportingBinding, ReportingCredential, ReportingFailureKind, ReportingScope, SaveBody, SaveOperation, ScopedResponse } from '../../features/result-reporting/contracts.ts'
import type { V1Completion } from '../../features/speed-test/home/v1-round.ts'
import type { GuestCredentialTransport } from '../hub/guest-credential.ts'
import type { GuestConfirmation } from '../hub/index.ts'
import type { HubResultsPort, HubResultsRequest } from '../hub/results-port.ts'
import type { TrustedReporting } from '../speed-test/reporting.ts'
import { isSaveBody } from '../../features/result-reporting/contracts.ts'
import { issueGuestCredential } from '../hub/guest-credential.ts'
import { REPORTING_READING_LIMITS } from '../speed-test/reporting.ts'
import { HUB_REQUEST_TIMEOUT_MS } from './hub-timeout.ts'

// 成绩出口与历史页共用同一条本人成绩出口；这里只按 Hub 合同拼路径、复核作用域，
// 不解码业务回执——回执判定仍留在 `features/result-reporting`。
const PRODUCT_PREFIX = '/precision-speed'
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
// 游客轮的匿名归属桶：Hub 不接收这个值，它只在本端把游客轮与成员轮分开。
// 真正的匿名归属由 `PrecisionGuest` 令牌在 Hub 侧解析，本端不猜游客主体。
const GUEST_SUBJECT = 'guest'
// 429 未给出 `Retry-After` 时的退避长度：本轮不上报，退避到期后再签发。
const GUEST_RETRY_FALLBACK_MS = 60_000

/**
 * 等签发的一次上限：与一次 Hub 请求同一个超时，并再受本轮窗口剩余时间约束。
 * 取更小的那个：签发超过一轮提交窗就不该再等，等到也已经超过可提交时间。
 */
const GUEST_ISSUE_TIMEOUT_MS = HUB_REQUEST_TIMEOUT_MS

/** 宿主定时器：只用来给「等签发」加上限，不需要与测速时钟对齐。 */
function hostSchedule(delayMs: number, run: () => void): () => void {
  const timer = setTimeout(run, delayMs)
  return () => clearTimeout(timer)
}

export interface WechatReportingSources {
  /** 与历史页共用的本人成绩会话；`credentialInstance` / `continuity` 由它维护。 */
  readonly session: OwnResultsSessionPort
  readonly results: HubResultsPort
  /** Hub 应用 UUID（≠ 微信 AppID）。 */
  readonly appId: string
  /** Hub 部署标识。 */
  readonly deployment: string
  /** 候选、自查与成绩共用的唯一 Hub origin；`ReportingScope.apiTarget` 取该值。 */
  readonly apiTarget: string
  /** 成绩出口的应用根，必须与 `results.appBase` 一致。 */
  readonly resultsBase: string
  /** 本装配唯一获准的测量口径令牌；只由适配器注册表给出，不从候选或页面推导。 */
  readonly methodId: string
  /** 提交窗与查证窗；由部署装配注入，缺省不放开。 */
  readonly policy: { readonly maxSubmitAgeMs: number, readonly receiptWindowMs: number }
  /** 可信绝对毫秒时钟。 */
  readonly now?: () => number
  /**
   * 给「等签发」加上限的定时器；缺省用宿主 `setTimeout`。
   * 宿主测试注入可控实现，避免真等 31 秒。
   */
  readonly schedule?: (delayMs: number, run: () => void) => () => void
  /** 宿主安全随机源；缺省用 `wx.getRandomValues`。池空时端口显式返回 undefined。 */
  readonly random?: (length: number) => Promise<Uint8Array>
  /**
   * 游客成绩出口。Hub 的成绩路由有 `A/G` 档：除成员 `Bearer` 外还接受
   * `Authorization: PrecisionGuest <token>`，所以匿名用户也有一条上报路径。
   *
   * 游客凭证是**上报专用的匿名归属桶**，不是「当前用户是游客」的身份断言：
   * 它不改变会话内核对身份的认定，社区发帖、举报、维护仍然只接受成员会话。
   * 缺该来源时游客路径整体闭锁，只本机保存。
   */
  readonly guest?: {
    /** 匿名签发传输：无正文、无账号头，与受信装配共用同一个宿主出口。 */
    readonly issue: GuestCredentialTransport
    /**
     * 组合方对「本轮没有成员会话，也按游客上报」的显式本地决定。
     * 端口自己不会把 `unavailable` 当成游客；只有组合方在这里给出决定且内核接受时，
     * 快照才变成 `guest`，随后的轮次按游客上报。这与内核约定一致：
     * 只有组合方获得独立、明确的本地无会话决策，才确认游客。
     * 返回值带原因分类：内核拒绝时原因必须能到达结果区，否则成绩静默只存本机。
     */
    readonly confirmGuestRound?: () => GuestConfirmation
  }
}

function tryRead<T>(read: () => T): T | undefined {
  try {
    return read()
  }
  catch {
    return undefined
  }
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * 上报作用域与本人成绩作用域是同一份身份投影：部署、API 目标、应用、主体和两枚引用标记都要逐项相等。
 * `apiTarget` 在成绩会话里是应用根，在 `ReportingScope` 里是 Hub origin，所以这里显式映射，不做字符串包含判断。
 */
function sameIdentity(scope: ReportingScope, session: OwnResultsScope, sources: WechatReportingSources): boolean {
  return scope.deployment === sources.deployment && scope.apiTarget === sources.apiTarget
    && scope.appId === sources.appId && scope.subjectKind === 'member'
    && scope.subjectId === session.subjectId
    && scope.credentialInstance === session.credentialInstance
    && scope.continuity === session.continuity
}

/**
 * 绑定与本人成绩会话是同一份身份：部署、API 目标、应用与主体相等。
 * 引用标记不属于绑定：它们是凭证的属性，在提交时由 `memberCredential` 现取。
 */
function sameBindingIdentity(binding: ReportingBinding, session: OwnResultsScope, sources: WechatReportingSources): boolean {
  return binding.deployment === sources.deployment && binding.apiTarget === sources.apiTarget
    && binding.appId === sources.appId && binding.subjectKind === 'member'
    && binding.subjectId === session.subjectId
}

function sameGuestIdentity(scope: ReportingScope, epoch: GuestEpoch, sources: WechatReportingSources): boolean {
  return scope.deployment === sources.deployment && scope.apiTarget === sources.apiTarget
    && scope.appId === sources.appId && scope.subjectKind === 'guest'
    && scope.subjectId === GUEST_SUBJECT
    && scope.credentialInstance === epoch.credentialInstance
    && scope.continuity === epoch.continuity
}

function formatUuidV4(bytes: Uint8Array): string {
  const value = bytes.slice(0, 16)
  value[6] = (value[6]! & 0x0F) | 0x40
  value[8] = (value[8]! & 0x3F) | 0x80
  let hex = ''
  for (const byte of value) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function hostRandom(length: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    try {
      wx.getRandomValues({
        length,
        success(response) {
          resolve(new Uint8Array(response.randomValues))
        },
        fail(error) {
          reject(new Error(error.errMsg))
        },
      })
    }
    catch (reason) {
      reject(reason)
    }
  })
}

/**
 * 安全 UUID 只在同步端口上交付，因此预先从宿主随机源填池；池空时返回 undefined，
 * 上报工厂据此放弃本轮，绝不退回 `Math.random` 或时间戳。
 */
function createUuidPool(random: (length: number) => Promise<Uint8Array>) {
  const pool: string[] = []
  let refilling = false
  function refill() {
    if (refilling) {
      return
    }
    refilling = true
    void random(16 * 4).then((bytes) => {
      for (let offset = 0; offset + 16 <= bytes.length; offset += 16) {
        pool.push(formatUuidV4(bytes.slice(offset, offset + 16)))
      }
    }).catch(() => {
      // 随机源不可用时保持空池：本轮不上报。
    }).finally(() => {
      refilling = false
    })
  }
  refill()

  return function createUuid(): string | undefined {
    if (!pool.length) {
      refill()
      return
    }
    const value = pool.shift()
    if (pool.length < 2) {
      refill()
    }
    return value
  }
}

/**
 * 游客授权纪元：一轮游客成绩的授权快照。`credentialInstance` / `continuity` 在纪元内保持不变，
 * 401 重签只换令牌，不换纪元——否则已经在途的轮次会因为「授权变了」丢掉刚成功的回执。
 * 这不是身份，只是上报端口内的匿名归属桶；成员身份仍只来自会话内核。
 */
interface GuestEpoch {
  readonly credentialInstance: object
  readonly continuity: object
  readonly expiresAtMs: number
}

/**
 * 把 Hub 结果出口装成首页要求的可信上报端口。
 *
 * 身份与凭证分两段：起测时 `readBinding()` 只交身份（这轮属于谁），提交时
 * `resolveCredential(binding, deadlineMs)` 再解析凭证（手上有没有 token）。
 * 出站顺序按 `features/result-reporting/README.md`：先解析凭证，再让成绩核心用该凭证调用
 * `authorizeSend(credential)`，返回 true 后在同一同步段取绑定并发出一次；这两步之间没有 await，
 * 也不重试、不换凭证、不降级为匿名。成绩核心始终看不到 token，端口只用 `scope` 决定响应归属。
 */
export function createWechatReportingPort(sources: WechatReportingSources): TrustedReporting {
  const { session, results } = sources
  const now = sources.now ?? Date.now
  const schedule = sources.schedule ?? hostSchedule
  const createSecureUuidV4 = createUuidPool(sources.random ?? hostRandom)
  const policy = Object.freeze({
    maxSubmitAgeMs: sources.policy.maxSubmitAgeMs,
    receiptWindowMs: sources.policy.receiptWindowMs,
  })

  function currentScope(): OwnResultsScope | undefined {
    const scope = tryRead(() => session.current())
    return scope && scope.deployment === sources.deployment && scope.appId === sources.appId
      && scope.apiTarget === sources.resultsBase
      ? scope
      : undefined
  }

  // 游客凭证只缓存在本端口实例里：不落盘、不进会话内核。它是上报专用的出站凭证，
  // 不是身份——离开本页或重启就从本机消失，下一次需要时重新签发。
  let guestEpoch: GuestEpoch | undefined
  let guestToken: string | undefined
  /** 签发端点未交付（404/501）：本实例不再尝试，游客只本机保存。 */
  let guestBlocked = false
  /** 429 退避截止；到期前不签发、不上报。 */
  let guestRetryAtMs = 0
  let guestIssuing: Promise<boolean> | undefined
  /** 游客纪元的对应代次；换代后旧凭证不再对应当前匿名桶。 */
  let guestGeneration: number | undefined

  /**
   * 最近一次上报未完成的分类。结果区据此说明「为什么这轮没有保存回执」。
   *
   * 只在授权读取或出站失败时写入，不重试、不降级。授权成功只清掉上一次**授权阶段**的原因，
   * 不清出站阶段的原因：同一轮出站失败后成绩核心还会再读一次授权（复核窗口），
   * 那次成功不能把刚发生的网络失败抹掉。
   */
  let recordedFailure: { readonly kind: ReportingFailureKind, readonly stage: 'authorization' | 'outbound' } | undefined

  function refuseAuthorization(reason: ReportingFailureKind): undefined {
    recordedFailure = { kind: reason, stage: 'authorization' }
    return undefined
  }

  function recordOutboundFailure(reason: ReportingFailureKind): void {
    recordedFailure = { kind: reason, stage: 'outbound' }
  }

  /**
   * 成绩核心放弃本轮上报时把原因交回来。
   *
   * 授权阶段的原因走 `refuseAuthorization`，与端口自己记账的路径共用同一条清除规则：
   * 后续一次成功的授权读取（`granted`）会把它消掉。出站阶段的原因不受 `granted` 影响，
   * 因为提交后还会再读一次授权，那次成功不能抹掉刚发生的放弃。
   */
  function recordFailure(reason: ReportingFailureKind, stage: 'authorization' | 'outbound'): void {
    if (stage === 'authorization') {
      refuseAuthorization(reason)
      return
    }
    recordOutboundFailure(reason)
  }

  function granted<T>(value: T): T {
    if (recordedFailure?.stage === 'authorization') {
      recordedFailure = undefined
    }
    return value
  }

  function readGuestSnapshot() {
    const snapshot = tryRead(() => results.current())
    return snapshot?.kind === 'guest' ? snapshot : undefined
  }

  function readGuestEpoch(): GuestEpoch | undefined {
    const at = tryRead(now)
    if (!isTime(at) || !guestEpoch) {
      return
    }
    if (at >= guestEpoch.expiresAtMs) {
      // 授权窗已过：丢弃旧纪元，下一次需要时重新签发。已在途的轮次本就应作废。
      guestEpoch = undefined
      guestToken = undefined
      return
    }
    return guestEpoch
  }

  /**
   * 签发一次并缓存；并发调用共用同一次签发。已持有纪元时只换令牌，保留授权窗与引用标记，
   * 所以 401 重签不会让在途轮次的授权快照失效。
   */
  function issueGuestToken(): Promise<boolean> {
    if (guestIssuing) {
      return guestIssuing
    }
    const guest = sources.guest
    const at = tryRead(now)
    if (!guest || guestBlocked || !isTime(at) || at < guestRetryAtMs || !readGuestSnapshot()) {
      return Promise.resolve(false)
    }
    const task = issueGuestCredential(guest.issue, sources.resultsBase, at)
    guestIssuing = task.result.then((outcome) => {
      if (outcome.kind === 'issued') {
        guestEpoch ??= Object.freeze({
          credentialInstance: Object.freeze({}),
          continuity: Object.freeze({}),
          expiresAtMs: outcome.credential.expiresAtMs,
        })
        guestToken = outcome.credential.guestToken
        return true
      }
      if (outcome.kind === 'absent' || outcome.kind === 'not-implemented') {
        // 路由不存在：能力未交付，降级本机只存，不重试。
        guestBlocked = true
      }
      else if (outcome.kind === 'rate-limited') {
        const retryAt = tryRead(now)
        const delay = typeof outcome.retryAfterSeconds === 'number'
          ? outcome.retryAfterSeconds * 1_000
          : GUEST_RETRY_FALLBACK_MS
        guestRetryAtMs = isTime(retryAt) ? retryAt + delay : guestRetryAtMs
      }
      return false
    }).catch(() => {
      // 签发链上的任何异常都只意味着「本轮没有凭证」，不得变成未处理的 rejection。
      return false
    }).finally(() => {
      guestIssuing = undefined
    })
    return guestIssuing
  }

  /**
   * 快照换代（离开游客又回来）后旧凭证不再对应当前匿名桶，丢弃重来。
   * 绑定捕获与凭证解析共用这一段，两处对代次的判断必须一致。
   */
  function syncGuestGeneration(generation: number): void {
    if (guestGeneration !== generation) {
      guestGeneration = generation
      guestEpoch = undefined
      guestToken = undefined
    }
  }

  function policyUsable(): boolean {
    return Number.isSafeInteger(policy.maxSubmitAgeMs) && policy.maxSubmitAgeMs > 0
      && Number.isSafeInteger(policy.receiptWindowMs) && policy.receiptWindowMs > 0
  }

  function bindingIdentity(): Pick<ReportingBinding, 'deployment' | 'apiTarget' | 'appId' | 'policy'> | undefined {
    return policyUsable()
      ? {
          deployment: sources.deployment,
          apiTarget: sources.apiTarget,
          appId: sources.appId,
          policy: Object.freeze({ maxSubmitAgeMs: policy.maxSubmitAgeMs, receiptWindowMs: policy.receiptWindowMs }),
        }
      : undefined
  }

  /**
   * 起测时捕获身份绑定：只需要身份，不需要凭证。
   *
   * 这是与「凭证解析」拆开的起点。旧实现把两者压进同一个同步捕获点，于是游客凭证还没签发
   * 就等于「这轮不能上报」，而签发其实几百毫秒后就完成了——首轮必然失败。
   * 这里只确认这轮属于谁（成员还是游客、哪个部署与应用），凭证留给提交时解析。
   */
  function readBinding(): ReportingBinding | undefined {
    const snapshot = tryRead(() => results.current())
    if (snapshot?.kind === 'unavailable') {
      // 内核按约定不把冷启动、退出和 401 自动当成游客。这里只在组合方给出
      // 明确的「本轮无成员会话」决定时确认一次；确认成功后同一次调用就继续走游客分支。
      const confirmGuestRound = sources.guest?.confirmGuestRound
      if (!confirmGuestRound) {
        // 没有游客出口：上报功能不存在，不是「这轮恰好没登录」。
        return refuseAuthorization('no-community')
      }
      const decision = tryRead(() => confirmGuestRound())
      // `already-set` 不是失败：内核说快照已经是目标状态，下面按最新快照继续。
      if (decision && !decision.ok && decision.reason !== 'already-set') {
        return refuseAuthorization(decision.reason)
      }
    }
    const latest = tryRead(() => results.current())
    const identity = bindingIdentity()
    if (!identity) {
      return refuseAuthorization('unavailable')
    }
    if (latest?.kind === 'guest') {
      syncGuestGeneration(latest.generation)
      return granted({ ...identity, subjectKind: 'guest', subjectId: GUEST_SUBJECT })
    }
    if (latest?.kind !== 'member') {
      return refuseAuthorization('signed-out')
    }
    const scope = currentScope()
    if (!scope || latest.userId !== scope.subjectId) {
      return refuseAuthorization('scope-mismatch')
    }
    return granted({ ...identity, subjectKind: 'member', subjectId: scope.subjectId })
  }

  /**
   * 等一次签发，上限是「本轮窗口剩余」与「一次 Hub 请求超时」中较小者。
   *
   * 等待只发生在提交阶段：起测从不等待签发。签发失败、退避中或窗口已过都在这里落成 `false`，
   * 由调用方记成 `guest-credential`——不再有「签发中」这个永远不会成功的终态。
   */
  function awaitGuestToken(deadlineMs: number): Promise<boolean> {
    const at = tryRead(now)
    if (!isTime(at)) {
      return Promise.resolve(false)
    }
    const budget = Math.min(deadlineMs - at, GUEST_ISSUE_TIMEOUT_MS)
    if (!(budget > 0)) {
      return Promise.resolve(false)
    }
    const issuing = issueGuestToken()
    return new Promise<boolean>((resolve) => {
      let settled = false
      let cancelTimer: () => void = () => {}
      function finish(value: boolean) {
        if (settled) {
          return
        }
        settled = true
        cancelTimer()
        resolve(value)
      }
      cancelTimer = schedule(budget, () => finish(false))
      void issuing.then(finish, () => finish(false))
    })
  }

  async function guestCredential(deadlineMs: number): Promise<ReportingCredential | undefined> {
    const snapshot = readGuestSnapshot()
    if (!snapshot) {
      return refuseAuthorization('signed-out')
    }
    syncGuestGeneration(snapshot.generation)
    if (!readGuestEpoch() || !guestToken) {
      // 手上没有凭证就在这里等签发；等不到就是「凭证没拿到」，不是「还在签发」。
      const issued = await awaitGuestToken(deadlineMs)
      if (!issued) {
        return refuseAuthorization('guest-credential')
      }
    }
    const epoch = readGuestEpoch()
    if (!epoch || !guestToken || !readGuestSnapshot()) {
      return refuseAuthorization('guest-credential')
    }
    return {
      scope: {
        deployment: sources.deployment,
        apiTarget: sources.apiTarget,
        appId: sources.appId,
        subjectKind: 'guest',
        subjectId: GUEST_SUBJECT,
        credentialInstance: epoch.credentialInstance,
        continuity: epoch.continuity,
      },
      credentialExpiresAtMs: epoch.expiresAtMs,
    }
  }

  function memberCredential(binding: ReportingBinding, at: number): ReportingCredential | undefined {
    const snapshot = tryRead(() => results.current())
    if (snapshot?.kind !== 'member' || snapshot.userId !== binding.subjectId) {
      return refuseAuthorization('signed-out')
    }
    const scope = currentScope()
    if (!scope || scope.subjectId !== binding.subjectId || !sameBindingIdentity(binding, scope, sources)) {
      return refuseAuthorization('scope-mismatch')
    }
    const credentialExpiresAtMs = tryRead(() => results.credentialExpiresAtMs?.())
    if (!isTime(credentialExpiresAtMs) || at >= credentialExpiresAtMs) {
      return refuseAuthorization('credential-expired')
    }
    return {
      scope: {
        deployment: sources.deployment,
        apiTarget: sources.apiTarget,
        appId: sources.appId,
        subjectKind: 'member',
        subjectId: scope.subjectId,
        credentialInstance: scope.credentialInstance,
        continuity: scope.continuity,
      },
      // 部署配置已删除独立的政策截止：凭证随当前凭证实例到期，不再有更长的本地有效期。
      credentialExpiresAtMs,
    }
  }

  /**
   * 提交时按绑定解析凭证。成员是同步读取，游客缺令牌时在这里等签发。
   * 绑定与端口装配不一致时按 `scope-mismatch` 拒绝：绑定是测速时捕获的，不能被后来的装配改写。
   */
  async function resolveCredential(binding: ReportingBinding, deadlineMs: number): Promise<ReportingCredential | undefined> {
    try {
      const at = tryRead(now)
      if (!isTime(at) || at >= deadlineMs) {
        return refuseAuthorization('unavailable')
      }
      if (binding.deployment !== sources.deployment || binding.apiTarget !== sources.apiTarget
        || binding.appId !== sources.appId) {
        return refuseAuthorization('scope-mismatch')
      }
      return binding.subjectKind === 'guest'
        ? await guestCredential(deadlineMs)
        : memberCredential(binding, at)
    }
    catch {
      // 解析链上的异常只意味着「这轮拿不到凭证」，不得变成未处理的 rejection。
      return refuseAuthorization('unavailable')
    }
  }

  function send(request: HubResultsRequest, credential: ReportingCredential): Promise<ScopedResponse> {
    const scope = credential.scope
    const sessionScope = currentScope()
    const snapshot = tryRead(() => results.current())
    if (!sessionScope || snapshot?.kind !== 'member' || snapshot.userId !== scope.subjectId
      || !sameIdentity(scope, sessionScope, sources)) {
      return Promise.reject(new Error('reporting scope changed'))
    }
    if (results.appBase !== sources.resultsBase) {
      return Promise.reject(new Error('reporting target mismatch'))
    }
    let task
    try {
      // 同一同步段：requestOnce 在这里捕获会话快照并绑定唯一 Bearer。
      task = results.requestOnce(snapshot, request)
    }
    catch {
      recordOutboundFailure('unavailable')
      return Promise.reject(new Error('reporting egress unavailable'))
    }
    return task.result.then(
      response => ({ scope, status: response.status, body: response.body }),
      () => {
        // 已授权但请求没回来：网络、超时或 401 被内核转成取消，统一归为出站失败。
        recordOutboundFailure('network')
        return Promise.reject(new Error('reporting egress failed'))
      },
    )
  }

  /**
   * 游客出站：按同一套路径/头策略校验，令牌只在最终出站时绑定为 `Authorization: PrecisionGuest`。
   * 401 说明令牌过期或失效：重签一次并只重发一次；重签不成则把 401 交回成绩核心，
   * 由它按「未上报」收敛，端口不自作主张重试。
   */
  function sendAsGuest(request: HubResultsRequest, credential: ReportingCredential): Promise<ScopedResponse> {
    const scope = credential.scope
    const asGuest = results.requestAsGuest
    const epoch = readGuestEpoch()
    const token = guestToken
    if (!asGuest || !epoch || !token || !readGuestSnapshot() || !sameGuestIdentity(scope, epoch, sources)) {
      return Promise.reject(new Error('reporting scope changed'))
    }
    if (results.appBase !== sources.resultsBase) {
      return Promise.reject(new Error('reporting target mismatch'))
    }
    let task
    try {
      // 同一同步段：内核在这里捕获游客快照并绑定 PrecisionGuest 令牌。
      task = asGuest(token, request)
    }
    catch {
      recordOutboundFailure('unavailable')
      return Promise.reject(new Error('reporting egress unavailable'))
    }
    return task.result.then((response) => {
      if (response.status !== 401) {
        return { scope, status: response.status, body: response.body }
      }
      return issueGuestToken().then((renewed) => {
        const next = renewed ? guestToken : undefined
        if (!next) {
          recordOutboundFailure('credential-expired')
          return { scope, status: response.status, body: response.body }
        }
        return asGuest(next, request).result.then(
          retried => ({ scope, status: retried.status, body: retried.body }),
          () => {
            recordOutboundFailure('network')
            return Promise.reject(new Error('reporting egress failed'))
          },
        )
      })
    }, () => {
      recordOutboundFailure('network')
      return Promise.reject(new Error('reporting egress failed'))
    })
  }

  /**
   * 最终出站复核：这是排队与拦截器之后的唯一复位点，必须用实际选中的精确作用域。
   * 成员走唯一 Bearer，游客走上报专用的 PrecisionGuest 令牌，两条路径都不再把凭证交给成绩核心。
   */
  async function dispatch(request: HubResultsRequest, operation: SaveOperation): Promise<ScopedResponse> {
    // 提交阶段才解析凭证：游客在这里等签发，起测从不等待。
    const credential = await resolveCredential(operation.binding, operation.deadlineMs)
    if (!credential) {
      throw new Error('reporting credential unavailable')
    }
    // 授权自检与出站必须在同一同步段：中间不得有 await，否则凭证可能已被替换。
    if (!operation.authorizeSend(credential)) {
      throw new Error('reporting egress refused')
    }
    return operation.binding.subjectKind === 'guest'
      ? sendAsGuest(request, credential)
      : send(request, credential)
  }

  function savePath(roundId: string): string {
    return `${sources.resultsBase}${PRODUCT_PREFIX}/me/results/${roundId}`
  }

  return {
    appId: sources.appId,
    deployment: sources.deployment,
    now: () => now(),
    createSecureUuidV4,
    readBinding() {
      return tryRead(readBinding)
    },
    resolveCredential,
    lastReportingFailure() {
      return recordedFailure?.kind
    },
    recordFailure,
    readFailure() {
      return recordedFailure?.kind
    },
    readSaveRegistration(binding: ReportingBinding, nodeId: string, methodId: string) {
      // 只有本装配登记过的口径才有数值上限；节点只做非空形状校验，因为 Hub 已删除节点级登记。
      return binding.appId === sources.appId && binding.deployment === sources.deployment
        && typeof nodeId === 'string' && nodeId.length > 0
        && methodId === sources.methodId
        ? REPORTING_READING_LIMITS
        : undefined
    },
    resolveApprovedMethod(binding: ReportingBinding, completion: V1Completion) {
      // 组合层只为已注册适配器的候选调用本端口；这里再核一次原绑定和该次完成事实的来源绑定，
      // 方法与数值上限不随候选或页面变化。
      const valid = binding.appId === sources.appId && binding.deployment === sources.deployment
        && binding.apiTarget === sources.apiTarget
        && typeof completion.nodeId === 'string' && completion.nodeId.length > 0
        && typeof completion.endpointFingerprint === 'string' && completion.endpointFingerprint.length > 0
        && typeof completion.measurementRound === 'string' && completion.measurementRound.length > 0
        && isTime(completion.completedAtMs)
        && typeof completion.latencyMs === 'number' && Number.isFinite(completion.latencyMs)
      return valid ? sources.methodId : undefined
    },
    subscribeInvalidation(invalidate: () => void) {
      // 会话内核在退出、换号、凭证丢失/替换和 401 时同步广播；未订阅就不允许本轮上报。
      return results.onChange(invalidate)
    },
    async save(operation: SaveOperation, body: SaveBody) {
      if (!isSaveBody(body) || !UUID_V4.test(operation.roundId)) {
        throw new Error('reporting body rejected')
      }
      // `summary` 是扁平纯数据，复制成普通对象交给出口的字段白名单；`intent` 原样保留。
      const summary: Record<string, string | number> = {}
      for (const [field, value] of Object.entries(body.summary)) {
        summary[field] = value
      }
      return dispatch({
        method: 'PUT',
        path: savePath(operation.roundId),
        headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' },
        body: { summary, intent: body.intent },
      }, operation)
    },
    async readSaveReceipt(operation: SaveOperation) {
      if (!UUID_V4.test(operation.roundId)) {
        throw new Error('reporting round rejected')
      }
      return dispatch({
        method: 'GET',
        path: `${sources.resultsBase}${PRODUCT_PREFIX}/me/results/receipts/save/${operation.roundId}`,
        headers: { 'Cache-Control': 'no-store' },
      }, operation)
    },
  }
}
