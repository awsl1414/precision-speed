/**
 * 游客匿名桶的本机持久化。
 *
 * 游客令牌原先只存在于上报端口的闭包里，「离开本页或重启就从本机消失」，于是：
 * 游客成绩虽然能保存，登录后却认领不回来（认领要求原令牌）；同一个人每次进页面都可能
 * 落进不同的匿名桶，成绩散落。要「游客无感、登录后行为正确」，令牌就必须跨页面、跨冷启动
 * 存活，并且与「哪个桶」绑定。
 *
 * `bucketId` 是本端生成的稳定标识，用来替代原先的常量 `'guest'`：不同令牌＝不同桶，
 * 本地成绩的 provenance scope 用它做段，才不会把「已失效匿名桶」的记录误当成当前桶的。
 * 它必须与令牌同生共死——令牌被丢弃或换发，就得换一个 bucketId。
 */
export interface GuestBucket {
  readonly guestToken: string
  readonly expiresAtMs: number
  readonly bucketId: string
}

export interface GuestBucketStorage {
  /** 读出仍然有效的桶；缺失、形状不符或已过期一律返回 undefined（调用方据此重签）。 */
  readonly read: (appId: string, deployment: string) => GuestBucket | undefined
  readonly write: (appId: string, deployment: string, bucket: GuestBucket) => void
  /** 令牌失效或换桶时清掉，避免旧令牌与新桶长期并存。 */
  readonly clear: (appId: string, deployment: string) => void
}

// 作用域段与桶标识都不许含冒号：键用冒号分隔，段内出现冒号会让不同应用串味。
const SCOPE_FIELD = /^[\w-]{1,128}$/
const BUCKET_KEY_PREFIX = 'precision-speed:guest:v1'
const GUEST_TOKEN = /^[\w-]{1,1024}$/

export function guestBucketKey(appId: string, deployment: string): string | undefined {
  // 作用域字段只接受可逆的窄字符集：键里出现分隔符会让不同应用或部署串味。
  return SCOPE_FIELD.test(appId) && SCOPE_FIELD.test(deployment)
    ? `${BUCKET_KEY_PREFIX}:${appId}:${deployment}`
    : undefined
}

function bucket(value: unknown): GuestBucket | undefined {
  if (typeof value !== 'object' || value === null) {
    return
  }
  const { guestToken, expiresAtMs, bucketId } = value as Record<string, unknown>
  return typeof guestToken === 'string' && GUEST_TOKEN.test(guestToken)
    && typeof expiresAtMs === 'number' && Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0
    && typeof bucketId === 'string' && SCOPE_FIELD.test(bucketId)
    ? { guestToken, expiresAtMs, bucketId }
    : undefined
}

/**
 * 宿主存储实现。读失败与读不到同样处理：返回 undefined，调用方会重新签发——
 * 匿名桶没有可恢复的历史，重建一个比沿用坏值安全。
 */
export function createWechatGuestBucketStorage(now: () => number = Date.now): GuestBucketStorage {
  function key(appId: string, deployment: string): string | undefined {
    const computed = guestBucketKey(appId, deployment)
    return computed
  }

  return {
    read(appId, deployment) {
      const storageKey = key(appId, deployment)
      if (!storageKey) {
        return
      }
      let stored: unknown
      try {
        stored = wx.getStorageSync<unknown>(storageKey)
      }
      catch {
        return
      }
      const parsed = bucket(stored === '' ? undefined : stored)
      const at = now()
      // 过期即视为不存在：不做「到期前续期」，续期会让匿名桶无限延长，
      // 而且救不了旧桶成绩（Hub 按令牌摘要认桶，新令牌解析不到旧成绩）。
      return parsed && Number.isSafeInteger(at) && parsed.expiresAtMs > at ? parsed : undefined
    },
    write(appId, deployment, value) {
      const storageKey = key(appId, deployment)
      if (!storageKey) {
        return
      }
      try {
        wx.setStorageSync(storageKey, value)
      }
      catch {
        // 写失败不能让游客轮次失败：本轮仍能把令牌用在这台设备的这一次会话里，
        // 只是下次冷启动会重新签发（进而落进新桶）。
      }
    },
    clear(appId, deployment) {
      const storageKey = key(appId, deployment)
      if (!storageKey) {
        return
      }
      try {
        wx.removeStorageSync(storageKey)
      }
      catch {
        // 清失败同样不阻塞：过期与换桶都有各自的判据，不依赖这次清理成功。
      }
    },
  }
}
