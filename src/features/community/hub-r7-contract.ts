type Guard<T> = (value: unknown) => value is T

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
}

export function shape<T>(required: { [K in keyof T]: Guard<T[K]> }): Guard<T>
export function shape<T extends object>(required: { [K in keyof T as {} extends Pick<T, K> ? never : K]: Guard<T[K]> }, optional: Record<string, Guard<unknown>>): Guard<T>
export function shape(required: Record<string, Guard<unknown>>, optional: Record<string, Guard<unknown>> = {}): Guard<unknown> {
  const owns = (value: unknown, key: string) => Object.prototype.hasOwnProperty.call(value, key)
  return (value): value is unknown => record(value)
    && Object.keys(required).every(key => owns(value, key) && required[key](value[key]))
    && Object.keys(value).every(key => owns(required, key) || (owns(optional, key) && optional[key](value[key])))
}

function members<const T extends readonly string[]>(...values: T): Guard<T[number]> {
  return (value): value is T[number] => typeof value === 'string' && values.some(item => item === value)
}

export function arrayOf<T>(item: Guard<T>): Guard<readonly T[]> {
  return (value): value is readonly T[] => {
    if (!Array.isArray(value))
      return false
    for (const element of value) {
      if (!item(element))
        return false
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
const state = members('published', 'rejected', 'reviewUnavailable', 'takenDown')
const yes: Guard<true> = (value): value is true => value === true
const no: Guard<false> = (value): value is false => value === false
const field = members('input', 'draftId', 'category', 'title', 'body', 'expectedRevision', 'unpublishedOnly', 'limit', 'idempotencyKey', 'mutationStartedAtMs')
const reason = members('invalid', 'unsupported', 'length', 'rejected', 'unavailable')

export type Category = Guarded<typeof category>
export type PostState = Guarded<typeof state>
type Guarded<G> = G extends Guard<infer T> ? T : never

export interface Issue {
  readonly field: Guarded<typeof field>
  readonly reason: Guarded<typeof reason>
  readonly index?: number
}
export const issues = arrayOf(shape<Issue>({ field, reason }, { index: integer }))

export interface PostSummary {
  readonly postId: string
  readonly category: Category
  readonly title: string
  readonly excerpt: string
  readonly nickname: string
  readonly publishedAtMs: number
  readonly replyCount: number
  readonly mine?: true
}
export interface PostDetail extends PostSummary {
  readonly body: string
  readonly revision: number
}
const publicFields = { postId: id, category, title: text, excerpt: text, nickname: text, publishedAtMs: integer, replyCount: integer }
export const postSummary = shape<PostSummary>(publicFields, { mine: yes })
export const postDetail = shape<PostDetail>({ ...publicFields, body: text, revision: positive }, { mine: yes })

export interface Reply {
  readonly replyId: string
  readonly nickname: string
  readonly body: string
  readonly publishedAtMs: number
  readonly mine?: true
}
export const reply = shape<Reply>({ replyId: id, nickname: text, body: text, publishedAtMs: integer }, { mine: yes })
export const replyReceipt = shape({ reply: (value): value is Reply & { readonly mine: true } => reply(value) && value.mine === true, replyCount: positive })
export const removed = shape({ removed: yes })
export const context = shape({ nickname: nullable(text), canModerate: no })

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
  readonly publishedAtMs?: number
  readonly issues?: readonly Issue[]
  readonly revisionDraft?: { readonly draftId: string }
}
export type AuthorDetail = (AuthorSummary & { readonly state: 'takenDown' }) | AuthorContent
const authorFields = { postId: id, title: text, revision: positive, submittedAtMs: integer, state }
export const authorSummary = shape<AuthorSummary>(authorFields)
const authorContent = shape<AuthorContent>({ ...authorFields, state: members('published', 'rejected', 'reviewUnavailable'), category, body: text }, {
  publishedAtMs: integer,
  issues,
  revisionDraft: shape({ draftId: id }),
})
export const authorDetail: Guard<AuthorDetail> = (value): value is AuthorDetail =>
  (authorSummary(value) && value.state === 'takenDown')
  || (authorContent(value) && validPublicationTime(value)
    && (value.state !== 'published' || (value.issues === undefined && value.revisionDraft === undefined)))

export interface Submission {
  readonly postId: string
  readonly revision: number
  readonly submittedAtMs: number
  readonly state: PostState
  readonly publishedAtMs?: number
}
export type PublishedSubmission = Submission & { readonly state: 'published', readonly publishedAtMs: number }
const submission = shape<Submission>({ postId: id, revision: positive, submittedAtMs: integer, state }, { publishedAtMs: integer })
function validPublicationTime(value: Pick<Submission, 'state' | 'publishedAtMs' | 'submittedAtMs'>) {
  return value.state === 'published'
    ? value.publishedAtMs !== undefined && value.publishedAtMs >= value.submittedAtMs
    : value.publishedAtMs === undefined
}
export const draftStatus = shape({ post: nullable((value): value is Submission => submission(value) && validPublicationTime(value)) })
export const publishedSubmission: Guard<PublishedSubmission> = (value): value is PublishedSubmission =>
  submission(value) && value.state === 'published' && validPublicationTime(value)

export interface WirePage<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
  readonly asOfMs: number
}
export function page<T>(item: Guard<T>): Guard<WirePage<T>> {
  return shape<WirePage<T>>({ items: arrayOf(item), nextCursor: nullable(text), asOfMs: integer })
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
