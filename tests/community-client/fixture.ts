import type { CloudErrorCode, CloudPageV1 } from '../../shared/cloud/index.ts'
import type { PostDetail, PostSummary, ReplyItem } from '../../src/features/community/index.ts'
import type { WechatCloudHost } from '../../src/platform/wechat/cloud.ts'

const metadata = { serverTimeMs: 2500, requestId: 'community-fixture' }

export function postSummary(postId = 'post-1', overrides: Partial<PostSummary> = {}): PostSummary {
  return {
    postId,
    category: 'networkExperience',
    title: '晚高峰测速体验',
    excerpt: '晚上的下载速度有波动。',
    nickname: '网友 0709',
    publishedAtMs: 1000,
    replyCount: 1,
    topics: [],
    moreTopics: false,
    imageCount: 0,
    ...overrides,
  }
}

export const postDetail: PostDetail = {
  ...postSummary(),
  body: '晚上的下载速度有波动。\n大家遇到过类似的问题吗？',
  imageIds: [],
  revision: 1,
}

export const reply: ReplyItem = { replyId: 'reply-1', nickname: '网友 0421', body: '可以先对比同一设备的有线测速。', publishedAtMs: 1200 }

export function page<Item>(items: Item[], nextCursor: string | null = null, asOfMs = 2000): CloudPageV1<Item> {
  return { items, nextCursor, asOfMs }
}

export function success<Data>(data: Data) {
  return { result: { ...metadata, ok: true, data } }
}

export function failure(code: CloudErrorCode) {
  return { result: { ...metadata, ok: false, error: { code, retryable: code === 'UNAVAILABLE' } } }
}

type CallOptions = Parameters<NonNullable<WechatCloudHost['cloud']>['callFunction']>[0]

export function cloudHost(respond: (data: CallOptions['data']['precisionBusinessRequest']) => unknown) {
  const inits: string[] = []
  const calls: CallOptions[] = []
  const storageReads: string[] = []
  const host: WechatCloudHost = {
    getStorageSync(key) {
      storageReads.push(key)
      return { sessionToken: 'local-fixture-session', expiresAtMs: 4_102_444_800_000 }
    },
    cloud: {
      init({ env }) { inits.push(env) },
      async callFunction(options) {
        calls.push(options)
        return respond(options.data.precisionBusinessRequest)
      },
    },
  }
  return { host, inits, calls, storageReads }
}
