import type { ScoreReportAttachment } from './score-report.ts'
import { validateTopicName } from '../../../shared/community/topic-name.ts'
import { hasCommunityImageCover, isCommunityImageIds } from '../community-media/image-projection.ts'

type Guard<T> = (value: unknown) => value is T

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
}

// 小程序运行时没有 `Object.hasOwn`（ES2022）；这里只能用 ES5 的 hasOwnProperty。
// 类型上 `value` 是 unknown，`Object.hasOwn` 也会因此报错。
// eslint-disable-next-line e18e/prefer-object-has-own -- 目标运行时不提供 Object.hasOwn。
const owns = (value: unknown, key: string) => Object.prototype.hasOwnProperty.call(value, key)

/**
 * 客户端提交的请求体守卫：字段集合必须恰好落在声明范围内。
 *
 * 多一个键说明调用方与契约脱节（发出去只会被 Hub 拒绝），必须当场拦下，所以这里保持严格白名单。
 * 服务端响应不要用它，用 `responseShape`。
 */
export function shape<T>(required: { [K in keyof T]: Guard<T[K]> }): Guard<T>
// eslint-disable-next-line ts/no-empty-object-type -- `{}` 是条件类型里「该键可省略」的判据，不是可赋值类型。
export function shape<T extends object>(required: { [K in keyof T as {} extends Pick<T, K> ? never : K]: Guard<T[K]> }, optional: Record<string, Guard<unknown>>): Guard<T>
export function shape(required: Record<string, Guard<unknown>>, optional: Record<string, Guard<unknown>> = {}): Guard<unknown> {
  return (value): value is unknown => record(value)
    && Object.keys(required).every(key => owns(value, key) && required[key](value[key]))
    && Object.keys(value).every(key => owns(required, key) || (owns(optional, key) && optional[key](value[key])))
}

/**
 * 服务端响应守卫：只校验登记过的字段，未登记的字段不参与判定。
 *
 * Hub 给响应加一个可选字段属于契约内的演进，客户端不认识它时只是不读，不该让整页读取失败：
 * 投影层（如 `hub-read.ts` 的 `toSummary`）逐字段拷贝，未知字段到不了页面。已知字段仍然严格：
 * 必填缺失、类型或取值不符一律判违约。
 *
 * 例外是隐私裁剪过的投影（帖子附件快照）：那里多一个键就是泄露，仍用 `shape` 拒绝。
 */
export function responseShape<T>(required: { [K in keyof T]: Guard<T[K]> }): Guard<T>
// eslint-disable-next-line ts/no-empty-object-type -- `{}` 是条件类型里「该键可省略」的判据，不是可赋值类型。
export function responseShape<T extends object>(required: { [K in keyof T as {} extends Pick<T, K> ? never : K]: Guard<T[K]> }, optional: Record<string, Guard<unknown>>): Guard<T>
export function responseShape(required: Record<string, Guard<unknown>>, optional: Record<string, Guard<unknown>> = {}): Guard<unknown> {
  return (value): value is unknown => record(value)
    && Object.keys(required).every(key => owns(value, key) && required[key](value[key]))
    && Object.keys(optional).every(key => !owns(value, key) || optional[key](value[key]))
}

function members<const T extends readonly string[]>(...values: T): Guard<T[number]> {
  return (value): value is T[number] => typeof value === 'string' && values.includes(value)
}

export function arrayOf<T>(item: Guard<T>): Guard<readonly T[]> {
  return (value): value is readonly T[] => {
    if (!Array.isArray(value)) {
      return false
    }
    for (const element of value) {
      if (!item(element)) {
        return false
      }
    }
    return true
  }
}

export function nullable<T>(guard: Guard<T>): Guard<T | null> {
  return (value): value is T | null => value === null || guard(value)
}

export const integer: Guard<number> = (value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
export const positive: Guard<number> = (value): value is number => integer(value) && value > 0
export const string: Guard<string> = (value): value is string => typeof value === 'string'
export const text: Guard<string> = (value): value is string => string(value) && !!value.trim() && !value.includes('\0')
export const id: Guard<string> = (value): value is string => text(value) && value !== '.' && value !== '..'
export const category = members('networkExperience', 'broadbandPlan')
const state = members('published', 'pending', 'rejected', 'reviewUnavailable', 'takenDown')
const yes: Guard<true> = (value): value is true => value === true
const flag: Guard<boolean> = (value): value is boolean => typeof value === 'boolean'
// `imageIds` 与 `scoreReport` 是用户可提交的富字段。配图已由 Hub 受理（见
// `community-media/hub-media-contract.ts`）；测速附件仍被 `422 not_implemented` 拒绝，
// 读侧靠 `unsupported` 把「能力未交付」与「用户填错」分开。
const field = members('input', 'draftId', 'category', 'title', 'body', 'expectedRevision', 'unpublishedOnly', 'limit', 'idempotencyKey', 'mutationStartedAtMs', 'imageIds', 'scoreReport')
const reason = members('invalid', 'unsupported', 'length', 'rejected', 'unavailable')

export type Category = Guarded<typeof category>
export type PostState = Guarded<typeof state>
type Guarded<G> = G extends Guard<infer T> ? T : never

export interface Issue {
  readonly field: Guarded<typeof field>
  readonly reason: Guarded<typeof reason>
  readonly index?: number
}
export const issues = arrayOf(responseShape<Issue>({ field, reason }, { index: integer }))

const canonicalTopicName: Guard<string> = (value): value is string => {
  if (typeof value !== 'string') {
    return false
  }
  const name = validateTopicName(value)
  return name.ok && name.displayName === value
}

export interface TopicReference {
  readonly topicId: string
  readonly name: string
}
const topicReference = responseShape<TopicReference>({ topicId: id, name: canonicalTopicName })

/** 写请求的话题项：已登记用 ID，新候选只用规范化名称，二者互斥。 */
export type TopicChoice = { readonly topicId: string } | { readonly name: string }
export const topicChoice: Guard<TopicChoice> = (value): value is TopicChoice => {
  if (!record(value)) {
    return false
  }
  const keys = Object.keys(value)
  return keys.length === 1
    && (keys[0] === 'topicId' ? id(value.topicId) : keys[0] === 'name' && canonicalTopicName(value.name))
}

/** 有序、互斥、至多 `max` 项；顺序即展示顺序，写请求按原顺序透传。 */
export function topicChoices(max: number): Guard<readonly TopicChoice[]> {
  return (value): value is readonly TopicChoice[] => arrayOf(topicChoice)(value)
    && value.length <= max
    && new Set(value.map(choice => 'topicId' in choice ? `topicId:${choice.topicId}` : `name:${choice.name}`)).size === value.length
}

function topicList(max: number): Guard<readonly TopicReference[]> {
  return (value): value is readonly TopicReference[] => arrayOf(topicReference)(value)
    && value.length <= max
    && new Set(value.map(topic => topic.topicId)).size === value.length
}

// 概要只展示前两项；详情保留全序。字段缺失视为 Hub 未投影话题，由读取侧补空集合。
const shownTopics = topicList(2)
const fullTopics = topicList(5)
const remainingTopicCount: Guard<number> = (value): value is number => integer(value) && value <= 3

/**
 * 公开投影里的成绩附件快照（契约第 6 节）：来源与三项读数。
 *
 * 这里刻意用严格 `shape`：附件是隐私裁剪后的投影，多一个键（`nodeLabel`、`resultId` 等）
 * 就是泄露，不按「多给了一点」放行。读数取非负安全整数，0 是合法读数（例如上传被判 0）。
 */
export const scoreAttachment = shape<ScoreReportAttachment>({
  source: members('userShare'),
  downloadBps: integer,
  uploadBps: integer,
  latencyMs: integer,
})

export interface PostSummary {
  readonly postId: string
  readonly category: Category
  readonly title: string
  readonly excerpt: string
  readonly nickname: string
  readonly publishedAtMs: number
  readonly replyCount: number
  readonly imageCount?: number
  readonly coverImageId?: string
  readonly topics?: readonly TopicReference[]
  readonly remainingTopicCount?: number
  readonly attachment?: ScoreReportAttachment
  readonly mine?: true
}
export interface PostDetail extends PostSummary {
  readonly body: string
  readonly revision: number
  readonly imageIds?: readonly string[]
}
const publicFields = { postId: id, category, title: text, excerpt: text, nickname: text, publishedAtMs: integer, replyCount: integer }
// `imageCount`/`coverImageId` 是 B3 新增的概要字段：只接受成对一致的值，
// 免得页面把「有 N 张图」当成「图都没加载出来」。
const mediaSummary = { imageCount: integer, coverImageId: id }
const summaryShape = responseShape<PostSummary>(publicFields, { mine: yes, topics: shownTopics, remainingTopicCount, attachment: scoreAttachment, ...mediaSummary })
export const postSummary: Guard<PostSummary> = (value): value is PostSummary => summaryShape(value)
  && (!('imageCount' in value) || hasCommunityImageCover(value.imageCount, value.coverImageId))
  // 概要有剩余项时必然已展示两项，否则剩余数无法解释。
  && ((value.remainingTopicCount ?? 0) === 0 || (value.topics?.length ?? 0) === 2)
export const postDetail = responseShape<PostDetail>({ ...publicFields, body: text, revision: positive }, {
  mine: yes,
  topics: fullTopics,
  // 详情是全序投影，不存在剩余项。
  remainingTopicCount: (value): value is number => value === 0,
  attachment: scoreAttachment,
  ...mediaSummary,
  imageIds: isCommunityImageIds as Guard<readonly string[]>,
})

export interface Reply {
  readonly replyId: string
  readonly nickname: string
  readonly body: string
  readonly publishedAtMs: number
  readonly mine?: true
}
export const reply = responseShape<Reply>({ replyId: id, nickname: text, body: text, publishedAtMs: integer }, { mine: yes })
export const replyReceipt = responseShape({ reply: (value): value is Reply & { readonly mine: true } => reply(value) && value.mine === true, replyCount: positive })
export const removed = responseShape({ removed: yes })
// `canModerate` 是布尔结论，两种取值都必须接受：Hub 读当前应用的维护角色表（T44），
// 只有非布尔值才算协议违约，不能把有权限的维护者当成坏响应拒掉。
export const context = responseShape({ nickname: nullable(text), canModerate: flag })

export interface AuthorSummary {
  readonly postId: string
  readonly title: string
  readonly revision: number
  readonly submittedAtMs: number
  readonly state: PostState
}
export interface AuthorContent extends AuthorSummary {
  readonly state: Exclude<PostState, 'takenDown'>
  readonly category: Category
  readonly body: string
  readonly imageIds?: readonly string[]
  readonly publishedAtMs?: number
  readonly issues?: readonly Issue[]
  readonly revisionDraft?: { readonly draftId: string }
  /** 作者贴的成绩快照；作者页按它渲染附件区块。 */
  readonly attachment?: ScoreReportAttachment
}
export type AuthorDetail = (AuthorSummary & { readonly state: 'takenDown' }) | AuthorContent
const authorFields = { postId: id, title: text, revision: positive, submittedAtMs: integer, state }
export const authorSummary = responseShape<AuthorSummary>(authorFields)
// 下架详情是「只剩五个字段」的裁剪投影：带上正文、图片或附件说明 Hub 投影违约，仍按严格白名单拒绝。
// 列表行不用它，否则 Hub 给作者行加一个可选字段就会让「我的发帖」整页读取失败。
const authorTakenDown = shape<AuthorSummary>(authorFields)
const authorContent = responseShape<AuthorContent>({ ...authorFields, state: members('published', 'pending', 'rejected', 'reviewUnavailable'), category, body: text }, {
  publishedAtMs: integer,
  issues,
  revisionDraft: responseShape({ draftId: id }),
  imageIds: isCommunityImageIds as Guard<readonly string[]>,
  attachment: scoreAttachment,
})
export const authorDetail: Guard<AuthorDetail> = (value): value is AuthorDetail =>
  (authorTakenDown(value) && value.state === 'takenDown')
  || (authorContent(value) && validPublicationTime(value)
    // 待审与失败版给该版的有序 `imageIds`；公开版不再回图片（避免当另一份发布资格缓存）。
    && (value.state === 'published'
      ? value.issues === undefined && value.revisionDraft === undefined && value.imageIds === undefined
      : value.imageIds !== undefined))

export interface Submission {
  readonly postId: string
  readonly revision: number
  readonly submittedAtMs: number
  readonly state: PostState
  readonly publishedAtMs?: number
}
export type PublishedSubmission = Submission & { readonly state: 'published', readonly publishedAtMs: number }
const submission = responseShape<Submission>({ postId: id, revision: positive, submittedAtMs: integer, state }, { publishedAtMs: integer })
function validPublicationTime(value: Pick<Submission, 'state' | 'publishedAtMs' | 'submittedAtMs'>) {
  return value.state === 'published'
    ? value.publishedAtMs !== undefined && value.publishedAtMs >= value.submittedAtMs
    : value.publishedAtMs === undefined
}
export const draftStatus = responseShape({ post: nullable((value): value is Submission => submission(value) && validPublicationTime(value)) })
export const publishedSubmission: Guard<PublishedSubmission> = (value): value is PublishedSubmission =>
  submission(value) && value.state === 'published' && validPublicationTime(value)

export interface WirePage<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
  readonly asOfMs: number
}
export function page<T>(item: Guard<T>): Guard<WirePage<T>> {
  return responseShape<WirePage<T>>({ items: arrayOf(item), nextCursor: nullable(text), asOfMs: integer })
}

export function pathSegment(value: unknown) {
  if (id(value)) {
    try {
      return encodeURIComponent(value)
    }
    catch {
      return undefined
    }
  }
}
