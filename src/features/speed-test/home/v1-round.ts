import type { MeasurementAdapter } from '../candidate-measurement.ts'
import type { CandidateBatch, CandidateRead, RoundBinding, RoundCandidate, RoundIdentity, RoundOperation } from '../candidate-round-contract.ts'
import type { SpeedTestClock, SpeedTestDependencies, SpeedTestMetrics, SpeedTestNetworkType, SpeedTestRunningState, SpeedTestStopped, SpeedTestStopReason } from '../contracts.ts'
import { measureCandidate } from '../candidate-measurement.ts'
import { CONFIGURED_READING_INTERVAL_MS, CONFIGURED_WARMUP_MS, LATENCY_SAMPLE_COUNT, PRE_MEASUREMENT_LIMIT_MS, probeCandidateLimit, readReadingIntervalMs, roundBudgetMs, selectionDeadlineMs } from '../candidate-round-contract.ts'
import { CONNECTION_LIMIT_MS, latencyMin, PING_LIMIT_MS, SpeedTestError } from '../measurement.ts'
import { runTimedOperation } from '../round-timed-operation.ts'

export interface CandidateControlReading extends RoundBinding {
  readonly validEnd: true
  readonly elapsedMs: number
}

export interface V1MeasurementAdapter extends MeasurementAdapter {
  readonly control: (input: {
    readonly purpose: 'selection' | 'latency'
    readonly candidate: RoundCandidate
    readonly identity: RoundIdentity
    readonly deadlineMs: number
  }) => RoundOperation<CandidateControlReading>
}

type Direction = 'download' | 'upload'
// 仪表盘读数覆盖的三个阶段：延迟读数与两个吞吐方向的读数走同一套节拍。
type ReadingPhase = Exclude<SpeedTestRunningState['phase'], 'connecting'>

export interface V1DisplayResult extends SpeedTestMetrics {
  readonly nodeLabel: string
  readonly completedAt: number
  readonly networkType: SpeedTestNetworkType
}

export interface V1Completion extends RoundBinding {
  readonly nodeId: string
  readonly nodeLabel: string
  readonly networkType: SpeedTestNetworkType
  readonly completedAtMs: number
  readonly latencyMs: number
  readonly download: Readonly<{ bytes: number, elapsedMs: number, limited: boolean }>
  readonly upload: Readonly<{ bytes: number, elapsedMs: number, limited: boolean }>
}

type LocalHistory = { readonly kind: 'retained', readonly id: string } | { readonly kind: 'not-retained' }

interface V1Succeeded {
  readonly status: 'succeeded'
  readonly roundId: string
  readonly result: V1DisplayResult
  readonly localHistory?: LocalHistory
  readonly probeMs: number
  readonly controlKind: RoundCandidate['control']['kind']
  readonly budgetLimited: Readonly<Partial<Record<Direction, true>>>
}

interface ControlDetails { readonly controlKind?: RoundCandidate['control']['kind'] }
type V1StopReason = SpeedTestStopReason | 'measurement-unavailable'
type Stopped = Omit<SpeedTestStopped, 'reason'> & ControlDetails & { readonly reason: V1StopReason }
type Outcome = V1Succeeded | Stopped
export type V1State = { readonly status: 'idle' } | (SpeedTestRunningState & ControlDetails) | Outcome

interface ReadInput { readonly roundStartedMs: number, readonly measurementRound: string, readonly useIpHint: boolean }
interface Dependencies extends Pick<SpeedTestDependencies, 'readConnection' | 'subscribeConnection' | 'createRoundId'> {
  readonly clock: SpeedTestClock
  readonly readIpHintConsent: () => boolean
  readonly readCandidates?: (input: ReadInput) => RoundOperation<CandidateRead>
  readonly adapterFor: (id: string) => V1MeasurementAdapter | undefined
  readonly retainCompletion?: (completion: V1Completion) => { readonly id: string } | undefined
}

interface RoundHandle {
  readonly result: Promise<Outcome>
  readonly completion: Promise<V1Completion | undefined>
  readonly cancel: () => void
}

interface Run {
  readonly handle: RoundHandle
  readonly id: string
  readonly started: number
  // 整轮截止。拿到候选前只覆盖前序阶段，候选到达后按本批 Hub 预算重算并重新挂表。
  deadline: number
  // 整轮兜底定时器的撤销句柄，重算截止时换掉它。
  roundTimer?: () => void
  readonly resolve: (outcome: Outcome, completion?: V1Completion) => void
  readonly releases: Set<() => void>
  completed: Partial<SpeedTestMetrics>
  limited: Partial<Record<Direction, true>>
  phase?: Exclude<SpeedTestRunningState['phase'], 'connecting'>
  probeMs?: number
  controlKind?: RoundCandidate['control']['kind']
  // 仪表盘实时读数；只服务运行态展示，不进入 completed 与最终成绩。
  reading: number | null
  // 上一次发布出去的样本点（累计字节 + 时钟）。节拍到点用它与本拍样本算窗口增量，不用
  // 适配器给的耗时：宿主会在同一帧集中派发多个分块，那段耗时可能只有几毫秒，用它换算
  // 会把后续窗口放大一个数量级。两个字段只在当前方向有效，换阶段时重置。
  readingBytes?: number
  readingAt?: number
  // 最近一次发布读数的时刻（墙钟），空档判据以它为起点；延迟读数没有字节锚点，只靠它。
  readingPublishedAt?: number
  // 本拍还没结算的最新样本。节拍内到达多条样本时只留最后一条：它带的是累计字节，
  // 前面的样本已经包含在里面，覆盖不会丢字节。
  pendingBytes?: number
  pendingAt?: number
  // 本拍还没结算的最新延迟采样（延迟口径是瞬时值，不做窗口换算）。
  pendingLatency?: number
  // 读数节拍定时器的撤销句柄：有有效读数后挂上，每拍结算后重挂，阶段切换与本轮结束时撤掉。
  readingTick?: () => void
  // 本阶段还没发布过读数：首条样本立即发布，同时启动节拍。
  readingFirst?: boolean
  // 适配器报告本方向仍有请求在途。宿主对带 `Content-Length` 的响应不回调分块时，一整段
  // 传输期间没有任何字节样本，读数是否有效只能看这个状态，不能看「多久没发布」。
  transferring?: boolean
  // 本轮最近一次从宿主时钟读到的时间。注入时钟未必单调，所有读点都要经过 readNow。
  lastNow: number
}

// 读数节拍与保持期的口径见 `candidate-round-contract.ts` 的 `READING_INTERVAL_*`：
// 节拍可在用例里注入，生产走构建期配置 `CONFIGURED_READING_INTERVAL_MS`。
// 保持期固定为节拍的 2 倍，与节拍共用同一个定时器（见 `armReadingTick`），不单挂保持期定时器。
interface ReadingOptions {
  /** 只供用例注入不同节拍；生产传构建期生效值。传非法值时按同一规则解析。 */
  readonly readingIntervalMs?: number
}

const candidateFailure: Record<Exclude<CandidateRead['kind'], 'ready'>, V1StopReason> = {
  'cancelled': 'cancelled',
  'timeout': 'timeout',
  'failed': 'network',
  'invalid': 'http',
  'unavailable': 'no-node',
  'busy': 'network',
  'rate-limited': 'rate-limited',
}

function release(stop: () => void) {
  try {
    stop()
  }
  catch {
    // 一个宿主释放失败不能跳过其余在途操作的中止。
  }
}

// 整轮预算只看本批候选的预算，取各条候选的最大值：Hub 的预算来自同一份 settings，
// 正常情况下完全相同；出现差异时按较大者推导，避免把预算较小那条当成整轮上限。
function batchBudget(candidates: readonly RoundCandidate[]): { readonly downloadMaxMs: number, readonly uploadMaxMs: number } {
  let downloadMaxMs = 0
  let uploadMaxMs = 0
  for (const candidate of candidates) {
    downloadMaxMs = Math.max(downloadMaxMs, candidate.budget.downloadMaxMs)
    uploadMaxMs = Math.max(uploadMaxMs, candidate.budget.uploadMaxMs)
  }
  return { downloadMaxMs, uploadMaxMs }
}

export function createV1RoundSession(deps: Dependencies, options: ReadingOptions = {}) {
  const { clock } = deps
  // 节拍与保持期在本轮会话内固定：每拍 `intervalMs` 结算一次；空档超过 `holdMs` 且本方向
  // 已无在途请求时回待测占位（判据见 `readingLapsed`）。
  // 用例用 `options.readingIntervalMs` 注入不同配置，生产走构建期生效值。
  const intervalMs = options.readingIntervalMs === undefined
    ? CONFIGURED_READING_INTERVAL_MS
    : readReadingIntervalMs(options.readingIntervalMs)
  const holdMs = 2 * intervalMs
  const listeners = new Set<(state: V1State) => void>()
  let state: V1State = { status: 'idle' }
  let active: Run | undefined
  let releasing: Run | undefined
  let foreground = true

  function publish(next: V1State) {
    state = next
    for (const listener of listeners) {
      if (state !== next) {
        break
      }
      listener(next)
    }
  }

  function finish(run: Run, outcome: Outcome, completion?: V1Completion) {
    if (active !== run) {
      return
    }
    active = undefined
    releasing = run
    state = outcome
    for (const stop of run.releases) {
      release(stop)
    }
    run.releases.clear()
    releasing = undefined
    run.resolve(outcome, completion)
    if (state === outcome) {
      publish(outcome)
    }
  }

  function details(run: Run) {
    return {
      ...(run.probeMs === undefined ? {} : { probeMs: run.probeMs }),
      ...(run.controlKind === undefined ? {} : { controlKind: run.controlKind }),
      ...(Object.keys(run.limited).length ? { budgetLimited: run.limited } : {}),
    }
  }

  function stop(run: Run, reason: V1StopReason, failedPhase?: Run['phase']) {
    finish(run, { status: 'stopped', roundId: run.id, reason, completed: run.completed, ...details(run), ...(failedPhase ? { failedPhase } : {}) })
  }

  // 整轮兑底定时器每换一次截止就重挂一次：候选到达前只覆盖前序阶段，拿到 Hub 预算后才
  // 覆盖到双向窗口。旧句柄必须先撤，否则新的截止还没到期就会被旧的 30 秒表提前结束。
  function armRoundDeadline(run: Run, deadline: number) {
    if (run.roundTimer) {
      run.releases.delete(run.roundTimer)
      release(run.roundTimer)
    }
    run.deadline = deadline
    const remaining = Math.max(0, deadline - clock.now())
    const cancel = clock.schedule(remaining, () => stop(run, 'timeout', run.phase))
    run.roundTimer = cancel
    run.releases.add(cancel)
  }

  // 只发布运行态，不读时钟：起测那一拍要在返回句柄前把 connecting 播出去。
  function publishRunning(run: Run, phase: SpeedTestRunningState['phase'], flags?: Pick<SpeedTestRunningState, 'checkingConnection' | 'waitingForCandidates'>) {
    if (active === run) {
      publish({ status: 'running', roundId: run.id, phase, reading: run.reading, completed: run.completed, ...details(run), ...flags })
    }
  }

  // 注入时钟是本轮唯一的时间轴，非有限值或回拨都说明计时不可信：本轮按计时失败终止，
  // 已发生的读数不再当作有效样本。旧路径（session.ts 的 checkTime）同样在每拍校验单调性。
  // 先终止再抛错，宿主即使吞掉异常也不会让轮次停在运行态，也不会重新挂表。
  function readNow(run: Run): number {
    const at = clock.now()
    if (!Number.isFinite(at) || at < run.lastNow) {
      stop(run, 'timing')
      throw new SpeedTestError('timing')
    }
    run.lastNow = at
    return at
  }

  // 阶段推进前统一校验时钟：回拨后窗口增量会出现负值、
  // `deadlineMs - now()` 的截止判据恒为负，读数与超时判定都会失真。
  function progress(run: Run, phase: SpeedTestRunningState['phase'], flags?: Pick<SpeedTestRunningState, 'checkingConnection' | 'waitingForCandidates'>) {
    if (active !== run) {
      return
    }
    readNow(run)
    publishRunning(run, phase, flags)
  }

  // 撤掉当前节拍。阶段切换、本轮结束与重挂下一拍都走这里，句柄同时从 `releases` 摘掉，
  // 避免被 `finish` 再撤一次。
  function clearReadingTick(run: Run) {
    const stop = run.readingTick
    run.readingTick = undefined
    if (stop) {
      run.releases.delete(stop)
      release(stop)
    }
  }

  // 进入新阶段：上一阶段的实时读数不能停在仪表盘上冒充本阶段读数，先回到待测占位。
  // 节拍与拍内样本一并丢掉：它们属于上一阶段，结算出来的窗口不能跨阶段。
  function enter(run: Run, phase: Exclude<SpeedTestRunningState['phase'], 'connecting'>) {
    run.phase = phase
    run.reading = null
    clearReadingTick(run)
    // 不在这里立墙钟锚点：进入阶段到真正开口传输之间还夹着该方向的稳定期预热（默认 1.5 秒），
    // 拿进入时刻当锚点会把首条读数按「含预热」的窗口除下去，读低一个量级。首条样本改用
    // 适配器自带的窗口（它的耗时从本方向开始传输算起），见 `report`。
    run.readingBytes = undefined
    run.readingAt = undefined
    run.readingPublishedAt = undefined
    run.pendingBytes = undefined
    run.pendingAt = undefined
    run.pendingLatency = undefined
    run.transferring = undefined
    run.readingFirst = true
    progress(run, phase)
  }

  // 上一读数已超出保持期：空档太久，仪表盘上的值不再代表「当前速率」。
  // 本方向仍有请求在途时不算空档：那段间隔里链路一直在传输，只是宿主没交付中间样本
  // （带 `Content-Length` 的响应不回调分块），把这段算成空档就是用户报的读数断续。
  // 保留多久由本方向的窗口兜底：到点结算后阶段就推进，读数不会停在一个已结束的方向上。
  function readingLapsed(run: Run, at: number): boolean {
    if (run.transferring === true) {
      return false
    }
    return run.reading !== null && run.readingPublishedAt !== undefined && at - run.readingPublishedAt > holdMs
  }

  // 一拍到点。有本拍样本就按「本拍样本 − 上次发布点」结算并把锚点移过去；没有样本只做
  // 保持期判定。重挂下一拍由 `armReadingTick` 的回调统一负责，所以这里只管「这一拍算什么」。
  // 拍内没有新样本时**保持上一读数**：读数不是「过期就清」，而是「超时才清」，清早了会让
  // 分段间隙重新变成闪动的占位。代价是空档后的第一条读数要等下一拍，与保持期本身的定义
  // 一致（它本来就是一个以节拍为单位的时长）。
  function settleReading(run: Run, phase: ReadingPhase, at: number) {
    const pendingBytes = run.pendingBytes
    const pendingAt = run.pendingAt
    run.pendingBytes = undefined
    run.pendingAt = undefined

    if (pendingBytes !== undefined && pendingAt !== undefined) {
      const anchorBytes = run.readingBytes
      const anchorAt = run.readingAt
      const windowMs = anchorAt === undefined ? 0 : pendingAt - anchorAt
      const rate = anchorBytes === undefined ? Number.NaN : (pendingBytes - anchorBytes) * 8 / (windowMs * 1000)
      // 锚点无条件前移到本拍样本：空档里适配器仍在累计字节，把锚点留在远处会让下一拍的窗口
      // 反复放大，读数虚高。
      run.readingBytes = pendingBytes
      run.readingAt = pendingAt
      // 样本是刚到达的真实字节，窗口又是从锚点到它的真实耗时，所以它总能发布：
      // 拿「距上次发布多久」把它判成失效，正是用户报的断续——段间隙里样本只在段完成时
      // 到达一次，那一拍既丢样本又回占位。
      if (windowMs > 0 && Number.isFinite(rate) && rate > 0) {
        run.reading = rate
        run.readingPublishedAt = pendingAt
        publishRunning(run, phase)
      }
      return
    }

    const pendingLatency = run.pendingLatency
    run.pendingLatency = undefined
    if (pendingLatency !== undefined) {
      // 延迟读数是瞬时值，不需要窗口换算，也不会把空档字节摊进分子，所以直接发布。
      run.reading = pendingLatency
      run.readingPublishedAt = at
      publishRunning(run, phase)
      return
    }

    // 本拍没有新样本：保持期内继续显示上一读数。超过保持期就回待测占位，并把字节锚点一并
    // 丢掉而不是归 0：空档里适配器仍在累计字节，把锚点置 0 会让缝隙后首个样本把整段方向的
    // 字节都除进一个小窗口，读数虚高。丢掉锚点后，下一条样本重新立锚点，再下一条才发布。
    if (readingLapsed(run, at)) {
      run.reading = null
      run.readingPublishedAt = undefined
      run.readingBytes = undefined
      run.readingAt = undefined
      publishRunning(run, phase)
    }
  }

  // 读数节拍：同一个定时器同时是发布节拍与空档到期（回占位）的唯一观察点，所以不另挂
  // 保持期定时器——停掉节拍就再也看不到空档，除非再挂第二个定时器。
  function armReadingTick(run: Run, phase: ReadingPhase) {
    clearReadingTick(run)
    let cancel: (() => void) | undefined
    const armed = clock.schedule(intervalMs, () => {
      run.readingTick = undefined
      if (cancel) {
        run.releases.delete(cancel)
      }
      // 阶段已经换了或本轮已结束：不结算、也不再重挂，旧阶段不能写进新阶段的读数。
      if (active !== run || run.phase !== phase) {
        return
      }
      let at: number
      try {
        at = readNow(run)
      }
      catch {
        return
      }
      settleReading(run, phase, at)
      // 节拍是唯一的时间源：每拍结算后无条件重挂下一拍，不论本拍有没有样本。
      if (active === run && run.phase === phase) {
        armReadingTick(run, phase)
      }
    })
    cancel = armed
    run.readingTick = armed
    run.releases.add(armed)
  }

  // 实时上报：字节与耗时同源（都来自适配器对累计量的回调），速率按锚点间的真实增量换算。
  function report(run: Run, direction: Direction, bytes: number, elapsedMs: number) {
    // 方向对不上说明上报来自已结束的方向，不能写进当前阶段的读数。
    if (active !== run || run.phase !== direction) {
      return
    }
    // 上报来自适配器的数据回调，异常不能抛回宿主连接；readNow 已经按计时失败终止本轮。
    let at: number
    try {
      at = readNow(run)
    }
    catch {
      return
    }
    // 适配器给的耗时只在首条样本里用作窗口起点，之后都走墙钟增量；非正耗时或非正字节不采信。
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0 || !Number.isFinite(bytes) || bytes <= 0) {
      return
    }
    // 首条样本立即发布并启动节拍：它自带窗口（适配器从本方向开始传输起算耗时），不必先攒满
    // 一拍，否则分段间隙又会让仪表盘停在占位上。之后到达的样本只更新 pending，由节拍统一结算。
    if (run.readingFirst) {
      const rate = bytes * 8 / (elapsedMs * 1000)
      if (Number.isFinite(rate) && rate > 0) {
        run.readingFirst = false
        run.readingBytes = bytes
        run.readingAt = at
        run.reading = rate
        run.readingPublishedAt = at
        publishRunning(run, direction)
        armReadingTick(run, direction)
        return
      }
    }
    run.pendingBytes = bytes
    run.pendingAt = at
    if (!run.readingTick) {
      armReadingTick(run, direction)
    }
  }

  // 适配器上报本方向是否有请求在途。它不产生读数，只决定空档判据要不要生效：
  // 传输中的长间隔是宿主的交付方式，不是「当前速率」失效。
  function reportTransfer(run: Run, direction: Direction, transferring: boolean) {
    // 方向对不上说明上报来自已结束的方向，不能改写当前阶段的判定依据。
    if (active !== run || run.phase !== direction) {
      return
    }
    run.transferring = transferring
  }

  // 延迟阶段与吞吐阶段同一口径：首条采样立即发布，之后每拍最多刷新一次。三次采样的聚合
  // 方式（中位数或最小值）由测量口径决定，这里只暴露已经测到的那一个值。
  function publishSample(run: Run, elapsedMs: number) {
    if (active !== run) {
      return
    }
    let at: number
    try {
      at = readNow(run)
    }
    catch {
      return
    }
    if (run.readingFirst) {
      run.readingFirst = false
      run.reading = elapsedMs
      run.readingPublishedAt = at
      publishRunning(run, 'latency')
      armReadingTick(run, 'latency')
      return
    }
    run.pendingLatency = elapsedMs
    if (!run.readingTick) {
      armReadingTick(run, 'latency')
    }
  }

  function track<T>(run: Run, create: () => RoundOperation<T>): Promise<T> {
    const operation = create()
    const cancel = () => operation.cancel()
    if (active === run) {
      run.releases.add(cancel)
    }
    else {
      release(cancel)
    }
    return operation.result.finally(() => run.releases.delete(cancel))
  }

  async function measure(run: Run, batch: CandidateBatch, networkType: SpeedTestNetworkType) {
    const weak = networkType === '2g' || networkType === '3g' || networkType === 'unknown'
    const selectionStarted = readNow(run)
    // 前序阶段把本该留给吞吐阶段的预算吃掉了（典型是真机主线程卡顿把兜底定时器拖后）：
    // 剩余时间装不下两个方向的稳定期加名义窗口，就在发任何吞吐请求之前判超时。不让某个方向
    // 拿到被截短的窗口再当作有效读数上报：那样得到的读数名义上合规、实际没测满。
    // 稳定期必须计入：`roundBudgetMs` 已把它算进整轮上限，这里少算会让前序阶段满额时误判。
    const directionBudget = batchBudget(batch.candidates)
    if (run.deadline - selectionStarted < 2 * CONFIGURED_WARMUP_MS + directionBudget.downloadMaxMs + directionBudget.uploadMaxMs) {
      stop(run, 'timeout')
      return
    }
    const approved = batch.candidates.flatMap((candidate) => {
      const adapter = deps.adapterFor(candidate.adapterId)
      const endpointFingerprint = adapter?.authorize(candidate)
      return adapter && endpointFingerprint
        ? [{ candidate, adapter, identity: Object.freeze({
            snapshotVersion: batch.snapshotVersion,
            measurementRound: run.id,
            endpointFingerprint,
            // 本轮的下载源随批次下达；候选之上没有下载端点。
            download: batch.download,
          }) }]
        : []
    }).slice(0, probeCandidateLimit(weak))
    const approvedAt = readNow(run)
    if (active !== run || !approved.length || approvedAt >= batch.deadlineMs) {
      stop(run, approvedAt >= batch.deadlineMs ? 'timeout' : 'measurement-unavailable')
      return
    }
    progress(run, 'connecting')
    if (active !== run) {
      return
    }
    async function control(node: (typeof approved)[number], purpose: 'selection' | 'latency', deadlineMs: number) {
      const started = readNow(run)
      const outcome = await track(run, () => runTimedOperation(clock, deadlineMs, () => {
        if (active !== run) {
          throw new Error('inactive round')
        }
        return node.adapter.control({ candidate: node.candidate, identity: node.identity, purpose, deadlineMs })
      }))
      if (outcome.kind !== 'received') {
        return { kind: outcome.kind }
      }
      const reading = outcome.value
      const ended = readNow(run)
      const { snapshotVersion, endpointFingerprint, measurementRound } = node.identity
      return reading?.validEnd === true && reading.snapshotVersion === snapshotVersion
        && reading.endpointFingerprint === endpointFingerprint && reading.measurementRound === measurementRound
        && Number.isFinite(reading.elapsedMs) && reading.elapsedMs >= 0 && reading.elapsedMs <= ended - started
        ? { kind: 'valid' as const, elapsedMs: reading.elapsedMs }
        : { kind: 'failed' as const }
    }

    const probes = await Promise.all(approved.map(async (node) => {
      const probe = await control(node, 'selection', selectionDeadlineMs(batch, node.candidate, selectionStarted, weak))
      return { node, elapsedMs: probe.elapsedMs }
    }))
    if (active !== run) {
      return
    }
    if (readNow(run) >= batch.deadlineMs) {
      stop(run, 'timeout')
      return
    }
    const selected = probes.reduce<(typeof probes)[number] | undefined>((best, probe) =>
      probe.elapsedMs !== undefined && (best?.elapsedMs === undefined || probe.elapsedMs < best.elapsedMs) ? probe : best, undefined)
    if (!selected || selected.elapsedMs === undefined) {
      stop(run, 'no-node')
      return
    }
    run.probeMs = selected.elapsedMs
    const { candidate, identity, adapter } = selected.node
    run.controlKind = candidate.control.kind
    enter(run, 'latency')
    const latency: number[] = []
    for (let index = 0; index < LATENCY_SAMPLE_COUNT; index++) {
      if (active !== run) {
        return
      }
      const sample = await control(selected.node, 'latency', Math.min(batch.deadlineMs, readNow(run) + PING_LIMIT_MS))
      if (sample.elapsedMs === undefined) {
        stop(run, sample.kind === 'timeout' ? 'timeout' : 'protocol', 'latency')
        return
      }
      latency.push(sample.elapsedMs)
      publishSample(run, sample.elapsedMs)
    }
    if (active !== run) {
      return
    }
    const latencyMs = latencyMin(latency.map(elapsedMs => ({ elapsedMs })))
    run.completed = { latencyMs }
    enter(run, 'download')
    if (active !== run) {
      return
    }
    function receiveDirection(direction: Direction, reading: V1Completion[Direction]) {
      const rate = reading.bytes * 8 / (reading.elapsedMs * 1000)
      if (!Number.isFinite(rate) || rate <= 0) {
        throw new Error('invalid rate')
      }
      run.completed = direction === 'download' ? { ...run.completed, downloadMbps: rate } : { ...run.completed, uploadMbps: rate }
      if (reading.limited) {
        run.limited = { ...run.limited, [direction]: true }
      }
      return rate
    }

    const measured = await track(run, () => measureCandidate({
      batch,
      candidateId: candidate.id,
      clock,
      adapterFor: () => ({ authorize: () => identity.endpointFingerprint, open: (...args) => adapter.open(...args) }),
      isCurrent: () => active === run,
      onDownload(reading) {
        receiveDirection('download', reading)
        enter(run, 'upload')
      },
      onProgress: (direction, bytes, elapsedMs) => report(run, direction, bytes, elapsedMs),
      onTransfer: (direction, transferring) => reportTransfer(run, direction, transferring),
    }))
    if (active !== run) {
      return
    }
    const settledAt = readNow(run)
    if (measured.kind !== 'complete' || settledAt >= batch.deadlineMs) {
      const reason = measured.kind === 'timeout' || (measured.kind === 'partial' && measured.reason === 'timeout')
        || settledAt >= batch.deadlineMs
        ? 'timeout'
        : 'protocol'
      stop(run, reason, run.phase)
      return
    }
    const downloadMbps = receiveDirection('download', measured.download)
    const uploadMbps = receiveDirection('upload', measured.upload)
    const completedAtMs = clock.calendarNow()
    if (!Number.isSafeInteger(completedAtMs) || completedAtMs < 0 || completedAtMs > 8.64e15) {
      stop(run, 'timing')
      return
    }
    const completion = Object.freeze({ snapshotVersion: identity.snapshotVersion, endpointFingerprint: identity.endpointFingerprint, measurementRound: identity.measurementRound, nodeId: candidate.id, nodeLabel: candidate.label, networkType, latencyMs, completedAtMs, download: Object.freeze(measured.download), upload: Object.freeze(measured.upload) })
    let localHistory: LocalHistory | undefined
    if (deps.retainCompletion) {
      let record: { readonly id: string } | undefined
      try {
        record = deps.retainCompletion(completion)
      }
      catch {
        // 本机写入失败不能覆盖测量成功，也不应触发重新测量。
      }
      localHistory = record ? { kind: 'retained', id: record.id } : { kind: 'not-retained' }
    }
    finish(run, { status: 'succeeded', roundId: run.id, probeMs: selected.elapsedMs, controlKind: candidate.control.kind, budgetLimited: run.limited, result: { latencyMs, downloadMbps, uploadMbps, completedAt: completedAtMs, networkType, nodeLabel: candidate.label }, ...(localHistory ? { localHistory } : {}) }, completion)
  }

  async function execute(run: Run, useIpHint: boolean) {
    if (active !== run) {
      return
    }
    const unwatch = deps.subscribeConnection(type => stop(run, type === 'offline' ? 'offline' : 'network-changed'))
    if (active !== run) {
      release(unwatch)
      return
    }
    run.releases.add(unwatch)
    const connection = await track(run, () => runTimedOperation(clock, Math.min(run.deadline, run.started + CONNECTION_LIMIT_MS), () => ({ result: deps.readConnection(), cancel() {} })))
    if (active !== run) {
      return
    }
    if (connection.kind !== 'received' || connection.value === 'offline') {
      stop(run, connection.kind === 'timeout' ? 'timeout' : connection.kind === 'received' ? 'offline' : 'network')
      return
    }
    const read = deps.readCandidates
    if (!read) {
      stop(run, 'unconfigured')
      return
    }
    progress(run, 'connecting', { waitingForCandidates: true })
    if (active !== run) {
      return
    }
    const reply = await track(run, () => read({ roundStartedMs: run.started, measurementRound: run.id, useIpHint }))
    if (active !== run) {
      return
    }
    if (reply.kind !== 'ready') {
      stop(run, candidateFailure[reply.kind])
      return
    }
    if (reply.batch.measurementRound !== run.id || !Number.isFinite(reply.batch.deadlineMs)) {
      stop(run, 'http')
      return
    }
    // 整轮截止由本批 Hub 预算推导：前序阶段上限之和 + 双向名义窗口 + 调度余量。候选源给出的
    // 截止是快照自身有效期，管的是「这批候选还能不能信」，不承担整轮预算，所以这里取较早者。
    // 不这样做就是原来的缺陷：整轮写死 30 秒，前序阶段花掉的每一秒都从上传窗口里扣。
    armRoundDeadline(run, run.started + roundBudgetMs(batchBudget(reply.batch.candidates)))
    const deadlineMs = Math.min(reply.batch.deadlineMs, run.deadline)
    if (deadlineMs <= clock.now()) {
      stop(run, 'timeout')
      return
    }
    await measure(run, deadlineMs === reply.batch.deadlineMs ? reply.batch : { ...reply.batch, deadlineMs }, connection.value)
  }

  return {
    getState: () => state,
    subscribe(listener: (snapshot: V1State) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    canStart: () => foreground && !active && !releasing,
    forgetLocalResult(id: string) {
      if (state.status === 'succeeded' && state.localHistory?.kind === 'retained' && state.localHistory.id === id) {
        publish({ status: 'idle' })
      }
    },
    startRound(): RoundHandle | undefined {
      const running = active ?? releasing
      if (running || !foreground) {
        return running?.handle
      }
      const started = clock.now()
      let resolveResult!: (outcome: Outcome) => void
      let resolveCompletion!: (completion?: V1Completion) => void
      const handle: RoundHandle = {
        result: new Promise(done => resolveResult = done),
        completion: new Promise(done => resolveCompletion = done),
        cancel() {
          if (active?.handle === handle) {
            stop(active, 'cancelled')
          }
        },
      }
      const run: Run = {
        handle,
        id: deps.createRoundId(),
        started,
        deadline: started + PRE_MEASUREMENT_LIMIT_MS,
        resolve(outcome, completion) {
          resolveCompletion(completion)
          resolveResult(outcome)
        },
        releases: new Set(),
        completed: {},
        limited: {},
        reading: null,
        lastNow: started,
      }
      active = run
      let useIpHint = false
      try {
        useIpHint = deps.readIpHintConsent() === true
      }
      catch {
        // 设置不可读不等于已同意；通用选站仍可用。
      }
      if (active === run) {
        armRoundDeadline(run, run.deadline)
        publishRunning(run, 'connecting', { checkingConnection: true })
        void execute(run, useIpHint).catch(() => stop(run, 'network', run.phase))
      }
      return handle
    },
    cancel() {
      if (active) {
        stop(active, 'cancelled')
      }
    },
    onPageShow() { foreground = true },
    onPageUnload() {
      foreground = false
      if (active) {
        stop(active, 'cancelled')
      }
    },
    onAppHide() {
      foreground = false
      if (active) {
        stop(active, 'background')
      }
    },
  }
}
