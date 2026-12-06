import type { MeasurementAdapter } from '../candidate-measurement.ts'
import type { CandidateBatch, CandidateRead, RoundBinding, RoundCandidate, RoundIdentity, RoundOperation } from '../candidate-round-contract.ts'
import type { SpeedTestClock, SpeedTestDependencies, SpeedTestMetrics, SpeedTestNetworkType, SpeedTestRunningState, SpeedTestStopped, SpeedTestStopReason } from '../contracts.ts'
import { measureCandidate } from '../candidate-measurement.ts'
import { CONFIGURED_WARMUP_MS, LATENCY_SAMPLE_COUNT, PRE_MEASUREMENT_LIMIT_MS, probeCandidateLimit, roundBudgetMs, selectionDeadlineMs } from '../candidate-round-contract.ts'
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
  // 上一个实时样本点（累计字节 + 时钟）。窗口速率由相邻两个样本的增量算出，
  // 不用适配器给的耗时：宿主会在同一帧集中派发多个分块，那段耗时可能只有几毫秒，
  // 用它换算会把后续窗口放大一个数量级。两个字段只在当前方向上有效，换阶段时重置。
  readingBytes?: number
  readingAt?: number
  // 本阶段还没发布过读数：首条样本用适配器自带的窗口换算，不等第二条样本。
  readingFirst?: boolean
  // 读数保持期的定时器撤销句柄：有有效读数后挂上，新读数换掉旧的，阶段切换与本轮结束时撤掉。
  readingHold?: () => void
  // 本轮最近一次从宿主时钟读到的时间。注入时钟未必单调，所有读点都要经过 readNow。
  lastNow: number
}

// 仪表盘实时读数的保持期基准：有有效读数后，空档内继续显示该读数，只有空档超过
// 2 倍这个基准仍没有新样本才回落待测占位。它不再是「最小发布间隔」——新样本晚于锚点就发布，
// 不再等凑满一个窗口，否则分段之间的间隙会让仪表盘一直停在 `—`。
const READING_HOLD_BASE_MS = 1_000
const READING_HOLD_MS = 2 * READING_HOLD_BASE_MS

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

export function createV1RoundSession(deps: Dependencies) {
  const { clock } = deps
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

  // 读数保持期：用定时器表达「超过」，否则只能在下一个样本到达时才发现空档，
  // 而那时已经没有读数可保。新读数会换掉旧定时器，阶段切换与本轮结束走 `releases` 撤销。
  function clearReadingHold(run: Run) {
    const stop = run.readingHold
    run.readingHold = undefined
    if (stop) {
      run.releases.delete(stop)
      release(stop)
    }
  }

  // 进入新阶段：上一阶段的实时读数不能停在仪表盘上冒充本阶段读数，先回到待测占位。
  function enter(run: Run, phase: Exclude<SpeedTestRunningState['phase'], 'connecting'>) {
    run.phase = phase
    run.reading = null
    clearReadingHold(run)
    // 不在这里立墙钟锚点：进入阶段到真正开口传输之间还夹着该方向的稳定期预热（默认 1.5 秒），
    // 拿进入时刻当锚点会把首条读数按「含预热」的窗口除下去，读低一个量级。首条样本改用
    // 适配器自带的窗口（它的耗时从本方向开始传输算起），见 `report`。
    run.readingBytes = undefined
    run.readingAt = undefined
    run.readingFirst = true
    progress(run, phase)
  }

  function armReadingHold(run: Run, direction: Direction) {
    clearReadingHold(run)
    let cancel: (() => void) | undefined
    const armed = clock.schedule(READING_HOLD_MS, () => {
      run.readingHold = undefined
      if (cancel) {
        run.releases.delete(cancel)
      }
      if (active !== run || run.phase !== direction) {
        return
      }
      try {
        readNow(run)
      }
      catch {
        return
      }
      // 空档已超过保持期：回到待测占位。字节锚点一并丢掉而不是归 0：空档里适配器仍在
      // 累计字节，把锚点置 0 会让缝隙后首个样本把整段方向的字节都除进一个小窗口，读数
      // 虚高。丢掉锚点后，下一条样本重新立锚点，再下一条样本才发布——只贵一条样本的间隔。
      run.reading = null
      run.readingBytes = undefined
      run.readingAt = undefined
      publishRunning(run, direction)
    })
    cancel = armed
    run.readingHold = armed
    run.releases.add(armed)
  }

  // 只有速率是有限正数时才发布：窗口内没有新增字节（例如只在途中重传）或计时异常时，
  // 保留上一个有效读数，锚点也不前移。
  function publishReading(run: Run, direction: Direction, bytes: number, at: number, rate: number) {
    if (!Number.isFinite(rate) || rate <= 0) {
      return
    }
    run.readingBytes = bytes
    run.readingAt = at
    run.reading = rate
    armReadingHold(run, direction)
    publishRunning(run, direction)
  }

  // 实时读数用相邻样本的增量换算：新样本时间晚于锚点即发布，不再要求凑满一个间隔。
  // 首条样本没有前一个点，改用适配器自带的耗时做窗口（它的起点就是本方向开始传输的时刻），
  // 因此首个读数不必等第二条样本，也不会把稳定期预热的耗时摊进来。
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
    // 适配器给的耗时只用于判断样本是否有效（非正耗时或非正字节不采信），速率的窗口除首条外
    // 都按墙钟增量算。
    if (!Number.isFinite(elapsedMs) || elapsedMs <= 0 || !Number.isFinite(bytes) || bytes <= 0) {
      return
    }
    if (run.readingFirst) {
      run.readingFirst = false
      publishReading(run, direction, bytes, at, bytes * 8 / (elapsedMs * 1000))
      return
    }
    const anchorBytes = run.readingBytes
    const anchorAt = run.readingAt
    if (anchorBytes === undefined || anchorAt === undefined) {
      // 空档后重新立锚点：下一条样本才发布，避免把空档里累计的字节除进一个小窗口。
      run.readingBytes = bytes
      run.readingAt = at
      return
    }
    const windowMs = at - anchorAt
    // 同一毫秒内到达的多个分块构不成窗口：锚点不前移，字节也不会丢，交给下一个样本一并换算。
    if (windowMs <= 0) {
      return
    }
    publishReading(run, direction, bytes, at, (bytes - anchorBytes) * 8 / (windowMs * 1000))
  }

  // 延迟阶段每次采样完成即更新仪表盘。三次采样的聚合方式（中位数或最小值）由测量口径
  // 决定，这里只暴露已经测到的那一个值，不在展示层参与聚合。
  function publishSample(run: Run, elapsedMs: number) {
    if (active !== run) {
      return
    }
    run.reading = elapsedMs
    progress(run, 'latency')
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
