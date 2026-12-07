import type { TopicBinding } from '../../features/community-hashtags/public-runtime.ts'
import type { HubMediaTarget } from '../../features/community-media/hub-media-contract.ts'
import type {
  OwnResultsRequest,
  OwnResultsScope,
  OwnResultsSessionPort,
} from '../../features/history/hub-results-client.ts'
import type { HubHistoryResultsBinding } from '../../features/history/hub-results-runtime.ts'
import type { BoardRequest, BoardResponse, PublicBoardTransport } from '../../features/ranking/anonymous-board.ts'
import type { ComparisonRequest, ComparisonTransport, ReadComparisonEvidence } from '../../features/ranking/anonymous-comparison.ts'
import type { HubCommunityBinding, HubCommunityPort, HubSessionSnapshot } from '../hub/community-port.ts'
import type { GuestConfirmation } from '../hub/index.ts'
import type { HubResultsPort, HubResultsRequest, HubScopedResultsBinding } from '../hub/results-port.ts'
import type { HubHttpRequest, HubHttpResponse, HubSessionHost, HubTask } from '../hub/transport.ts'
import type { PublicEgressResponse, TrustedPublicEgressPort } from '../speed-test/public-egress.ts'
import type { WechatRequest } from './request.ts'
import { bindCommunityTopics } from '../../features/community-hashtags/public-runtime.ts'
import { communityPathPrefix } from '../../features/community-media/hub-media-contract.ts'
import { communityMediaAccess, communityMediaRequiresAction, createHubMediaSend } from '../../features/community-media/hub-media.ts'
import { createHubR7Community } from '../../features/community/hub-r7-client.ts'
import { bindHubHistoryResults } from '../../features/history/hub-results-runtime.ts'
import { provenanceScopeKey } from '../../features/history/index.ts'
import { createHubModerationClient } from '../../features/moderation/hub-client.ts'
import { readProvenanceEvidence } from '../../features/ranking/provenance-evidence.ts'
import { createHubSessionClient } from '../hub/index.ts'
import { readAppSegment, readHttpsOrigin } from '../hub/origin.ts'
import { decodeUtf8, encodeUtf8, exchangeWechat, parseJsonStrict, toArrayBuffer } from './hub-exchange.ts'
import { HUB_REQUEST_TIMEOUT_MS } from './hub-timeout.ts'
import { requestWechat } from './request.ts'

// 可信装配只接受显式门控和环境值。所有端口都从这一处取得唯一会话和唯一 Bearer；
// 页面、路由参数和服务响应都不能替换 origin/app/部署标识。
export interface HubTrustedConfig {
  /** 联调门判定，取自 `hub-env`：`false` 是正常未配置，`true` 声明「这是正确配置的构建」。 */
  readonly trusted: boolean
  readonly origin: unknown
  readonly app: unknown
  readonly environment: unknown
  /** Hub 应用 UUID（≠ 微信 AppID），用于本人成绩作用域。 */
  readonly appId: unknown
  readonly maxClockSkewMs?: unknown
}

export interface HubTrustedDependencies {
  readonly request?: WechatRequest
  readonly login?: () => HubTask<string>
  readonly now?: () => number
  readonly random?: (length: number) => Promise<Uint8Array>
}

/** 已通过配置契约的受信输入：下游不再对同一批值做第二次格式检查。 */
interface ResolvedTrustedConfig {
  readonly origin: string
  readonly app: string
  /** 应用根：`{origin}/api/v1/apps/{app}`。 */
  readonly base: string
  readonly environment: string
  readonly appId: string
  readonly maxClockSkewMs: number
}

export interface RankingTrustedPorts {
  readonly maxClockSkewMs: number
  readonly board: PublicBoardTransport
  readonly comparison: {
    readonly transport: ComparisonTransport
    readonly readEvidence: ReadComparisonEvidence
    /** 匿名比较是必须带 `Idempotency-Key` 的 POST，键由宿主安全随机源供给。 */
    readonly createActionKey: () => string | undefined
  }
}

export interface HubCommunityAssembly {
  /** 只消费 B6 同代出口的 R7 客户端；无会话时各操作自行返回不可用。 */
  readonly client: ReturnType<typeof createHubR7Community>
  /** 举报与维护出口：与社区读写共用同一会话内核，无端口时全部操作不可用。 */
  readonly moderation: ReturnType<typeof createHubModerationClient>
  /** 写动作键来自宿主安全随机源；池空时返回 undefined，业务层据此拒绝写入。 */
  readonly createActionKey: () => string | undefined
  /** 登录只经这里显式发起，页面不持有凭据。 */
  readonly login: ReturnType<typeof createHubSessionClient>
  /**
   * 社区公开读的游客提升入口：只在打开社区页时调用，表示组合方在这一页给出
   * 「按无会话游客读取」的独立本地决定。与成绩上报的 `guest.confirmGuestRound`
   * 语义平行但用途不同，不共用同一条路径。内核只拒绝功能不可用（社区出口未装配、
   * 请求出口不可用）与已是目标状态；时序状态不构成拒绝理由（见 `confirmGuest` 注释）。
   */
  readonly confirmGuestRead: () => boolean
  /** 社区配图：写图与图票签发共用同一会话内核，字节只认图票。 */
  readonly media: HubCommunityMedia | undefined
}

export interface HubCommunityMedia {
  readonly target: HubMediaTarget
  /** 已带唯一 Bearer 的配图请求出口；无会话出口时为 undefined。 */
  readonly send: ReturnType<typeof createHubMediaSend>
  /**
   * 字节上传用的授权头。`wx.uploadFile` 由宿主直接发请求、不走 `send`，
   * 否则 Hub 的私有上传入口（`security: sessionBearer`）只会回 401。
   */
  readonly authorization: () => Readonly<Record<string, string>> | undefined
  readonly createActionKey: () => string | undefined
  readonly now: () => number
}

export interface HubTrustedAssembly {
  readonly session: ReturnType<typeof createHubSessionClient>
  readonly ranking: RankingTrustedPorts
  /** 社区文字与作者 R7 消费层；页面只经它读写，不直接接触会话端口。 */
  readonly community: HubCommunityAssembly
  /** 绑定历史页消费的本人成绩单例；返回值用于撤下。 */
  readonly bindResults: () => () => void
  /** 绑定话题页消费的读取单例；返回值用于撤下。 */
  readonly bindTopics: () => () => void
  /** 宿主安全随机动作键；池空时返回 undefined，写入方据此显式拒绝。 */
  readonly createActionKey: () => string | undefined
  /**
   * 测速上报需要的身份与出站来源：与历史页共用同一个本人成绩会话和唯一 Bearer，
   * 因此两处看到的 `credentialInstance` / `continuity` 是同一枚引用。缺成绩出口时为 undefined，
   * 调用方必须保持闭锁。
   */
  readonly reporting: HubTrustedReportingSources | undefined
  /** 网络详情公网出口自查的匿名 GET；URL 与响应校验仍由 `speed-test/public-egress` 决定。 */
  readonly publicEgress: TrustedPublicEgressPort
}

/** 上报端口的受信来源；`apiTarget` 是 Hub origin，`resultsBase` 是成绩出口的应用根。 */
export interface HubTrustedReportingSources {
  readonly session: OwnResultsSessionPort
  readonly results: HubResultsPort
  /** Hub 应用 UUID（≠ 微信 AppID）。 */
  readonly appId: string
  /** Hub 部署标识。 */
  readonly deployment: string
  /** 唯一 HTTPS Hub origin。 */
  readonly apiTarget: string
  /** `{origin}/api/v1/apps/{app}`。 */
  readonly resultsBase: string
  /**
   * 游客成绩出口：匿名签发传输 + 组合方「本轮没有成员会话」的显式决定。
   * 游客凭证是上报专用的匿名归属桶，不改变会话内核的身份认定。
   */
  readonly guest?: {
    readonly issue: { readonly requestOnce: (request: HubHttpRequest) => HubTask<HubHttpResponse> }
    readonly confirmGuestRound?: () => GuestConfirmation
  }
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const MAX_HUB_BODY_BYTES = 256 * 1024
const TOPIC_BODY_BYTES = 64 * 1024

function validEnvironment(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function validAppId(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4.test(value)
}

/**
 * 未配置 `VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS` 时的时钟容差。
 *
 * 这个值的语义是「容忍服务端时间戳早于客户端时钟多少毫秒」。榜单校验的下界是
 * 「请求发出时刻减本容差」，而 Hub 的 `asOfMs` 在收到请求之后才生成，再经微信网络回程
 * 才到达客户端；设备时钟又常有毫秒级前漂。默认 0 等于要求服务端时间戳不早于客户端
 * 发出请求的那一刻，分布式时钟下不成立：合法的 200 空榜会被判 `protocol`，排行永久失败。
 * 折叠为 0 的另一个方向同样脆弱——服务端提交时间到收包之间的抖动也落在同一条判据上。
 *
 * 取 4000 ms：典型往返加 Hub 处理在数百毫秒量级，真机抖动实测可达数秒，4 秒覆盖这一量级；
 * 同时远小于榜单 168 小时窗口与 60 秒上限，设备时钟严重偏差时几条判据仍会拒绝回执。
 * 改这里会同时影响 `anonymous-board-wire.ts` 与 `anonymous-board.ts` 的判据松紧。
 */
export const DEFAULT_HUB_CLOCK_SKEW_MS = 4000

function readSkew(value: unknown): number | undefined {
  // 环境变量缺省时编译产物是空串而不是 undefined；空串按未设置处理，回落非零默认。
  if (value === undefined || value === '') {
    return DEFAULT_HUB_CLOCK_SKEW_MS
  }
  const skew = typeof value === 'string' && /^\d{1,5}$/.test(value) ? Number(value) : value
  return typeof skew === 'number' && Number.isInteger(skew) && skew >= 0 && skew <= 60_000 ? skew : undefined
}

/**
 * 宿主回执正文的承载类型：解码与校验是两件事。这里只把字节解成 JSON 值，
 * 具体形状（对象/数组/标量）由各接口的响应契约在消费侧校验，因此不另设业务类型，
 * 也不把不符预期的正文压成空值。
 */
function decodeBody(bytes: ArrayBuffer): HubHttpResponse['body'] {
  if (bytes.byteLength === 0) {
    return
  }
  try {
    return parseJsonStrict(decodeUtf8(new Uint8Array(bytes)))
  }
  catch {
    // 解不出来就只交回状态码和头，让内核按协议异常处理，不伪造正文。

  }
}

/**
 * 把内核的 `HubHttpRequest` 交给原生 `wx.request`。会话请求的正文是 JSON，
 * 成绩/社区请求的正文同样只在平台层编码一次。
 */
function createSessionHost(config: {
  readonly request: WechatRequest
  readonly login: () => HubTask<string>
}): HubSessionHost {
  const { request, login } = config
  return {
    requestOnce(input: HubHttpRequest): HubTask<HubHttpResponse> {
      const body = input.body ? toArrayBuffer(encodeUtf8(JSON.stringify(input.body))) : undefined
      const exchange = exchangeWechat({
        url: input.url,
        method: input.method,
        header: input.headers,
        maxResponseBytes: MAX_HUB_BODY_BYTES,
        timeoutMs: HUB_REQUEST_TIMEOUT_MS,
        ...(body ? { body } : {}),
      }, { request })
      return {
        result: exchange.result.then((response) => {
          const decoded = decodeBody(response.body)
          return {
            status: response.status,
            headers: response.headers,
            ...(decoded !== undefined ? { body: decoded } : {}),
          }
        }),
        cancel: exchange.cancel,
      }
    },
    requestLoginCode: login,
  }
}

function headerPairs(headers: Readonly<Record<string, string>>): readonly (readonly [string, string])[] {
  return Object.entries(headers)
}

function createPublicEgressTransport(request: WechatRequest): TrustedPublicEgressPort {
  return {
    get(input) {
      const exchange = exchangeWechat({
        url: input.url,
        method: 'GET',
        header: { 'Accept': 'application/json', 'Cache-Control': 'no-store' },
        maxResponseBytes: input.maxResponseBytes,
        timeoutMs: input.deadlineMs - Date.now(),
      }, { request })
      return {
        cancel: exchange.cancel,
        result: exchange.result.then((response): PublicEgressResponse => ({
          status: response.status,
          headers: response.headers,
          body: response.body,
          // 宿主不回报最终响应 URL；与榜单传输同样以请求 URL 固定，真机靠 `redirect: 'manual'`、
          // DevTools 靠 3xx 判失败守住目标，`readAddress` 因此仍能拒绝跳转后的回执。
          responseUrl: input.url,
        })),
      }
    },
  }
}

function createBoardTransport(request: WechatRequest): PublicBoardTransport {
  return (input: BoardRequest) => {
    const exchange = exchangeWechat({
      url: input.url,
      method: 'GET',
      header: input.headers,
      maxResponseBytes: input.maxResponseBytes,
      timeoutMs: input.timeoutMs,
    }, { request })
    return {
      cancel: exchange.cancel,
      result: exchange.result.then((response): BoardResponse => ({
        status: response.status,
        headers: headerPairs(response.headers),
        bodyText: decodeUtf8(new Uint8Array(response.body)),
        // 宿主不回报最终响应 URL；控制器要求精确相等，因此固定为请求 URL，
        // 真机靠 `redirect: 'manual'`、DevTools 靠 3xx 判失败守住目标（DevTools 不发该选项，
        // 否则会被追加 `_wx_redirect=manual` 而遭 Hub 拒收）。
        source: { request: input, finalUrl: input.url },
      })),
    }
  }
}

function createComparisonTransport(request: WechatRequest): ComparisonTransport {
  return (input: ComparisonRequest) => {
    const exchange = exchangeWechat({
      url: input.url,
      method: 'POST',
      header: input.headers,
      body: toArrayBuffer(encodeUtf8(input.bodyText)),
      maxResponseBytes: input.maxResponseBytes,
      timeoutMs: input.timeoutMs,
    }, { request })
    return {
      cancel: exchange.cancel,
      result: exchange.result.then((response): BoardResponse => ({
        status: response.status,
        headers: headerPairs(response.headers),
        bodyText: decodeUtf8(new Uint8Array(response.body)),
        source: { request: input, finalUrl: input.url },
      })),
    }
  }
}

interface ScopeReferences {
  readonly credentialInstance: object
  readonly continuity: object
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

function sameScope(a: OwnResultsScope, b: OwnResultsScope): boolean {
  return a.deployment === b.deployment && a.apiTarget === b.apiTarget && a.appId === b.appId
    && a.subjectId === b.subjectId && a.credentialInstance === b.credentialInstance
    && a.continuity === b.continuity
}

function toHubResultsRequest(input: OwnResultsRequest): HubResultsRequest {
  return {
    method: input.method,
    path: input.path,
    ...(input.query ? { query: input.query } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
    ...(input.body ? { body: input.body } : {}),
  }
}

/**
 * 把内核的成员快照投影成本人成绩作用域。凭证实例按“代次 + 主体”复用同一引用，
 * 使同代请求通过引用校验；换号、退出或过期后新代次自然得到新引用。
 */
/**
 * 动作键必须来自宿主安全随机源。`createActionKey` 是同步接口，因此预先填池；
 * 池空时返回 undefined，让业务层显式拒绝写入，绝不退回伪随机。
 */
function createActionKeyPool(random: (length: number) => Promise<Uint8Array>) {
  const pool: string[] = []
  let refilling = false
  let waiters: ((key: string | undefined) => void)[] = []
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
      // 随机源不可用时保持空池：写动作会显式不可用。
    }).finally(() => {
      refilling = false
      // 池空说明这次填充失败，等待方拿到 undefined 后退回不可用，而不是无限等待。
      const pending = waiters
      waiters = []
      for (const settle of pending) {
        settle(pool.shift())
      }
      if (pending.length && pool.length < 2) {
        refill()
      }
    })
  }
  function take(): string | undefined {
    const key = pool.shift()
    if (key && pool.length < 2) {
      refill()
    }
    return key
  }
  refill()

  /** 同步取键：池空时触发补池并返回 undefined，调用方据此拒绝写入。 */
  function createActionKey(): string | undefined {
    const key = take()
    if (!key) {
      refill()
    }
    return key
  }

  /** 登录等必须带键的 POST 用它等待安全随机键；仍拿不到时返回 undefined。 */
  async function acquireActionKey(): Promise<string | undefined> {
    const key = take()
    if (key) {
      return key
    }
    return new Promise<string | undefined>((resolve) => {
      waiters.push(resolve)
      refill()
    })
  }

  return { createActionKey, acquireActionKey }
}

/**
 * 把内核的成员快照投影成本人成绩作用域。凭证实例按“代次 + 主体”复用同一引用，
 * 使同代请求通过引用校验；换号、退出或过期后新代次自然得到新引用。
 */
function createResultsSession(config: {
  readonly client: ReturnType<typeof createHubSessionClient>
  readonly appId: string
  readonly environment: string
  readonly createActionKey: () => string | undefined
}): OwnResultsSessionPort {
  const { client, appId, environment } = config
  const continuity = Object.freeze({})
  const references = new Map<string, ScopeReferences>()

  function referencesFor(snapshot: Extract<HubSessionSnapshot, { kind: 'member' }>): ScopeReferences {
    const key = `${snapshot.generation}:${snapshot.userId}`
    let reference = references.get(key)
    if (!reference) {
      reference = Object.freeze({ credentialInstance: Object.freeze({}), continuity })
      references.set(key, reference)
      // 只保留最近两代，避免长时间运行后无限增长。
      if (references.size > 2) {
        references.delete(references.keys().next().value as string)
      }
    }
    return reference
  }

  function scopeNow(): OwnResultsScope | undefined {
    const results = client.results
    const snapshot = results?.current()
    if (!results || !snapshot || snapshot.kind !== 'member') {
      return
    }
    const reference = referencesFor(snapshot)
    return Object.freeze({
      deployment: environment,
      apiTarget: results.appBase,
      appId,
      subjectId: snapshot.userId,
      credentialInstance: reference.credentialInstance,
      continuity: reference.continuity,
      // 认领需要原游客双证；当前装配没有游客凭证来源，保持关闭。
      claim: false,
    })
  }

  return {
    current: scopeNow,
    onChange(listener) {
      const results = client.results
      return results ? results.onChange(listener) : () => {}
    },
    requestOnce(expected, request) {
      const results = client.results
      const snapshot = results?.current()
      const scope = scopeNow()
      if (!results || !snapshot || !scope || !sameScope(scope, expected)) {
        throw new Error('results session unavailable')
      }
      return results.requestOnce(snapshot, toHubResultsRequest(request))
    },
  }
}

/**
 * 社区配图与文字共用同一会话内核：写图与图票签发带唯一 Bearer，字节只认图票。
 * 目标从可信配置拼成，不从页面、回包或旧媒体 origin 推导。
 */
function createCommunityMedia(
  port: HubCommunityPort,
  config: {
    readonly origin: string
    readonly base: string
    readonly createActionKey: () => string | undefined
  },
): HubCommunityMedia {
  // origin 与 base 都是同一解析的结果，应用根由规范化 origin 的后缀直接得出。
  const appPath = config.base.slice(config.origin.length)
  return {
    target: Object.freeze({ origin: config.origin, appPath }),
    send: createHubMediaSend({ base: config.base, port }),
    authorization: () => port.authorizationHeaders?.(),
    createActionKey: config.createActionKey,
    now: Date.now,
  }
}

/**
 * 社区文字／作者的读取和写入都经 R7 客户端，B6 出口只在这里交给组合层。
 * 读与写能力按同一可信装配开放。缺 B6 出口时仍返回一个全操作不可用的客户端，
 * 让页面显式闭锁，而不是回落到旧云或把空结果当成正常。
 */
function createCommunityAgent(config: {
  readonly client: ReturnType<typeof createHubSessionClient>
  readonly origin: string
  readonly app: string
  readonly base: string
  readonly environment: string
  readonly createActionKey: () => string | undefined
}): HubCommunityAssembly {
  const port = config.client.community
  const client = createHubR7Community({
    origin: config.origin,
    app: config.app,
    environment: config.environment,
    ...(port ? { session: port } : {}),
  })
  return {
    client,
    // 举报与维护走独立端口，但共用这一个 HubCommunityPort：同一会话、同一 Bearer。
    moderation: createHubModerationClient(port),
    createActionKey: config.createActionKey,
    login: config.client,
    confirmGuestRead() {
      // 组合方在打开社区页时给出「本页按无会话游客读」的本地决定，由内核按当前快照执行。
      // 不能放到应用启动，也不能在 401、404 或依赖故障后调用。
      // 社区页只需要「这一页能不能按游客读」，原因分类只给成绩上报用。
      return port ? config.client.confirmGuest().ok : false
    },
    media: port ? createCommunityMedia(port, config) : undefined,
  }
}

/**
 * 社区 R7 覆盖文字、作者与本人读写 12 个 method/path；举报与维护另走
 * `features/moderation/hub-client.ts`。社区配图的五条路由由
 * `features/community-media/hub-media.ts` 单独判定，这里只做委派，
 * 避免同一套路径在平台层再写一遍。
 */
function createCommunityAccess(): HubCommunityBinding['access'] {
  const page = (query: string, keys: readonly string[]) => {
    const supplied = query ? query.split('&').map(pair => pair.split('=')[0]) : []
    return supplied.every(key => keys.includes(key))
  }
  const body = (value: HubHttpRequest['body'], keys: readonly string[]) => {
    if (!value || typeof value !== 'object') {
      return false
    }
    return Object.keys(value).every(key => keys.includes(key))
  }
  return ({ method, path, query, body: payload }) => {
    const media = communityMediaAccess({ method, path, query, body: payload })
    if (media) {
      return media
    }
    if (method === 'GET') {
      if ((path === '/posts' && page(query, ['limit', 'cursor', 'category']))
        || (/^\/posts\/[^/]+$/.test(path) && !query)
        || (/^\/posts\/[^/]+\/replies$/.test(path) && page(query, ['limit', 'cursor']))
        || (/^\/topics\/[^/]+\/posts$/.test(path) && page(query, ['limit', 'cursor']))) {
        return 'public'
      }
      if ((path === '/me/posts' && page(query, ['limit', 'cursor']))
        || (/^\/me\/(?:posts\/[^/]+|drafts\/[^/]+\/submission|context)$/.test(path) && !query)) {
        return 'member'
      }
      // 举报队列与详情只对成员开放；是否具备维护权限由 Hub 查角色表并回 403。
      if ((path === '/reports' && page(query, ['state', 'limit', 'cursor']))
        || (/^\/reports\/[^/]+$/.test(path) && !query)) {
        return 'member'
      }
      return
    }
    if (method === 'POST' && !query) {
      // 话题、图片与测速记录按页面既有字段名放行；Hub 尚未实现图片与附件字段，
      // 由服务端判定未知字段并拒绝，客户端不做预剥离。
      if ((path === '/posts' && body(payload, ['draftId', 'category', 'title', 'body', 'topics', 'imageIds', 'scoreReport']))
        || (/^\/posts\/[^/]+\/revisions$/.test(path) && body(payload, ['mode', 'expectedRevision', 'category', 'title', 'body', 'topics', 'imageIds', 'scoreReport']))
        || (/^\/posts\/[^/]+\/replies$/.test(path) && body(payload, ['body']))
        // 举报按 Hub 的 CreateReport 字段放行；理由与目标由服务端再校验。
        || (path === '/reports' && body(payload, ['targetType', 'targetId', 'reason']))
        || (/^\/reports\/[^/]+\/resolution$/.test(path) && body(payload, ['expectedTargetRevision']))) {
        return 'member'
      }
      return
    }
    if (method === 'DELETE'
      && !query
      && (/^\/posts\/[^/]+$/.test(path) || /^\/replies\/[^/]+$/.test(path))) {
      return 'member'
    }
  }
}

/**
 * 删除帖子用无正文 DELETE，版本前置条件放在 `X-Expected-Revision` 头。
 *
 * 回复删除在设计文件里同样要求 `X-Expected-Revision`，但 `Reply` 投影不包含 `revision`，
 * 客户端没有可发送的来源；在此之前不把回复列入强制头范围，避免本地直接拦死删除。
 * 这条差异已记入交付报告，待 Hub 补齐回复版本或放宽该要求。
 */
function communityRequiresRevision({ method, path }: { method: string, path: string }): boolean {
  return method === 'DELETE' && /^\/posts\/[^/]+$/.test(path)
}

function resultsBinding(): HubScopedResultsBinding {
  return {
    pathPrefix: '/precision-speed',
    // 精确路由、查询与头策略由 results-port 校验；这里只声明成绩出口仅限成员。
    access: () => 'member',
  }
}

function delayedLogin(): HubTask<string> {
  let finished = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolve!: (code: string) => void
  let reject!: (reason: unknown) => void
  const result = new Promise<string>((onSuccess, onFailure) => {
    resolve = onSuccess
    reject = onFailure
  })
  function settle(): boolean {
    if (finished) {
      return false
    }
    finished = true
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    return true
  }
  try {
    wx.login({
      timeout: HUB_REQUEST_TIMEOUT_MS,
      success(response) {
        if (settle()) {
          resolve(response.code)
        }
      },
      fail(error) {
        if (settle()) {
          reject(new Error(error.errMsg))
        }
      },
    })
  }
  catch (reason) {
    settle()
    reject(reason)
  }
  timer = setTimeout(() => {
    if (settle()) {
      // wx.login 无法中止；这里只放弃等待，迟到回调因已结算被丢弃。
      reject(new Error('login timed out'))
    }
  }, HUB_REQUEST_TIMEOUT_MS)
  return {
    result,
    cancel() {
      if (settle()) {
        reject(new Error('login cancelled'))
      }
    },
  }
}

function secureRandom(length: number): Promise<Uint8Array> {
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

function misconfigured(problem: string): never {
  throw new Error(`VITE_PRECISION_SPEED_HUB_TRUSTED=1 但 Hub 配置无效：${problem}`)
}

/**
 * 受信装配的配置契约。门控关闭是正常态（未配置联调），返回 undefined 让调用方保持闭锁；
 * 门控打开即声明「这是正确配置的构建」，此时任何不合格都抛错——装配发生在模块导入期，
 * 错误会立刻进入控制台并让构建无法启动，不再和「未配置」退化成同一个 undefined。
 */
function resolveTrustedConfig(config: HubTrustedConfig): ResolvedTrustedConfig | undefined {
  if (!config.trusted) {
    return
  }
  const origin = readHttpsOrigin(config.origin)
    ?? misconfigured('VITE_PRECISION_SPEED_HUB_ORIGIN 必须是 HTTPS 源，不含路径、查询或片段')
  const app = readAppSegment(config.app)
    ?? misconfigured('VITE_PRECISION_SPEED_HUB_APP 必须是应用段（小写字母、数字和连字符，最长 63）')
  const environment = validEnvironment(config.environment)
    ? config.environment
    : misconfigured('VITE_PRECISION_SPEED_HUB_ENVIRONMENT 必须是非空且首尾无空白的部署标识')
  const appId = validAppId(config.appId)
    ? config.appId
    : misconfigured('VITE_PRECISION_SPEED_HUB_APP_ID 必须是规范小写 UUID v4')
  const maxClockSkewMs = readSkew(config.maxClockSkewMs)
    ?? misconfigured('VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS 必须是 0–60000 的整数毫秒')
  // 应用根由规范化 origin 与已校验的应用段拼成，下游不再各自再拼一次。
  return { origin, app, base: `${origin}/api/v1/apps/${app}`, environment, appId, maxClockSkewMs }
}

/**
 * 构造受信装配。门控关闭时返回 undefined，调用方保持原闭锁行为，不产生任何网络或登录副作用；
 * 门控打开而配置不合格时抛错，不倒退成静默闭锁。
 */
export function createHubTrustedAssembly(
  config: HubTrustedConfig,
  dependencies: HubTrustedDependencies = {},
): HubTrustedAssembly | undefined {
  const resolved = resolveTrustedConfig(config)
  if (!resolved) {
    return
  }
  const { origin, app, base: appBaseUrl, environment, appId, maxClockSkewMs } = resolved
  const request = dependencies.request ?? requestWechat
  const login = dependencies.login ?? delayedLogin
  const random = dependencies.random ?? secureRandom
  const now = dependencies.now ?? Date.now

  // 同一个宿主出口给会话内核与游客凭证签发：两者都是无正文、无账号头的匿名请求，
  // 所以目标、缓存、跳转、超时与取消语义必须来自同一份实现。
  const host = createSessionHost({ request, login })

  const { createActionKey, acquireActionKey } = createActionKeyPool(random)
  // 创建会话是必须带规范 `Idempotency-Key` 的 POST：登录等待同一条安全随机键池。
  const sessionKeys = { create: acquireActionKey }
  const client = createHubSessionClient(
    { origin, app },
    host,
    now,
    // 部署标识与社区路径前缀一起固定；替换绑定即销毁旧实例。
    // 是否需要动作头也随绑定固定：图票签发是唯一不带动作头的写入口。
    {
      environment,
      pathPrefix: communityPathPrefix,
      access: createCommunityAccess(),
      requiresAction: communityMediaRequiresAction,
      requiresRevision: communityRequiresRevision,
    },
    resultsBinding(),
    sessionKeys,
  )
  const communityAgent = createCommunityAgent({
    client,
    origin,
    app,
    base: appBaseUrl,
    environment,
    createActionKey,
  })

  // 本人成绩会话只建一次：历史页与测速上报必须落在同一份“代次 + 主体 -> 引用标记”映射上，
  // 否则同一登录上下文会得到不同的 `credentialInstance`，上报轮次会被自己的作用域校验拒掉。
  const results = client.results
  const resultsSession = results
    ? createResultsSession({ client, appId, environment, createActionKey })
    : undefined

  function bindResults() {
    if (!resultsSession) {
      return () => {}
    }
    const options: HubHistoryResultsBinding = {
      origin,
      app,
      environment,
      session: resultsSession,
      createActionKey,
    }
    return bindHubHistoryResults(options)
  }

  function bindTopics() {
    const session = client.community
    if (!session) {
      return () => {}
    }
    const options: TopicBinding = {
      origin,
      app,
      environment,
      session,
      // 发帖页已由本项目接管，话题预填直接写当前草稿，按当前会话决定是否沿用。
      canPrefillCompose: () => true,
      anonymous: {
        appBase: appBaseUrl,
        environment,
        requestOnce(input) {
          const exchange = exchangeWechat({
            url: input.url,
            method: input.method,
            header: input.headers,
            maxResponseBytes: TOPIC_BODY_BYTES,
            timeoutMs: HUB_REQUEST_TIMEOUT_MS,
          }, { request })
          return {
            result: exchange.result.then((response) => {
              const body = decodeBody(response.body)
              return {
                status: response.status,
                headers: response.headers,
                ...(body !== undefined ? { body } : {}),
              }
            }),
            cancel: exchange.cancel,
          }
        },
      },
    }
    return bindCommunityTopics(options)
  }

  return {
    session: client,
    community: communityAgent,
    ranking: {
      maxClockSkewMs,
      board: createBoardTransport(request),
      comparison: {
        transport: createComparisonTransport(request),
        createActionKey,
        // 比较资格只读本机记录上的保存回执绑定：作用域、保留截止与完成时刻都要对得上，
        // 否则不提供资格。这里同步读取，不发请求，也不从展示读数反推原始 bps。
        readEvidence: (record, scope) => {
          // 页面给的是环境里的原始 origin，装配层持有规范化后的值；按同一规则归一后再比，
          // 否则尾斜杠或大小写差异会让合法绑定恒判不可比较（正是这次要修的症状）。
          if (readHttpsOrigin(scope.origin) !== origin || scope.app !== app) {
            return
          }
          const current = resultsSession?.current()
          const at = now()
          if (!current || !Number.isFinite(at)) {
            return
          }
          return readProvenanceEvidence(record, provenanceScopeKey({
            deployment: environment,
            apiTarget: origin,
            appId,
            subjectKind: 'member',
            subjectId: current.subjectId,
          }), at)
        },
      },
    },
    bindResults,
    bindTopics,
    // 网络详情的公网出口自查与排行匿名读取共用 wy.request 出口，但各有预算与响应形状，
    // 因此只在装配层交出匿名 GET 能力，URL、超时和字段校验留在 `public-egress`。
    publicEgress: createPublicEgressTransport(request),
    createActionKey,
    reporting: results && resultsSession
      ? {
          session: resultsSession,
          results,
          appId,
          deployment: environment,
          apiTarget: origin,
          resultsBase: appBaseUrl,
          guest: {
            // 游客凭证签发与测速上报都是匿名场景：成绩路由的 `A/G` 档接受
            // `Authorization: PrecisionGuest`，这里只交出匿名传输与“本轮按游客上报”的决定。
            issue: { requestOnce: input => host.requestOnce(input) },
            confirmGuestRound() {
              // 组合方在这里给出「本轮没有成员会话」的显式本地决定；内核只拒绝功能不可用
              // （社区出口未装配、请求出口不可用），并把原因交回上报端口，让结果区能说明为什么没上报。
              const community = client.community
              return community ? client.confirmGuest() : { ok: false, reason: 'no-community' }
            },
          },
        }
      : undefined,
  }
}
