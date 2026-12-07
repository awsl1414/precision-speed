/**
 * 社区配图写入的失败明细。
 *
 * 配图失败在页面上只有一句「上传失败」，原因也只落到 `reserve | upload | complete | expired`
 * 这种粗分类：Hub 在 422 里回的 `details.issues[{ index, key, reason }]` 是唯一能指出
 * 「第几张图的哪个字段不对」的信息，客户端把它塌成 `invalid-request` 之后就没了。
 * 没有这份明细，所有的字段级拒绝都只能靠猜，跨仓排障无法收敛。
 */
export type MediaFailureStage = 'reserve' | 'upload' | 'complete' | 'cancel' | 'cancelled-images' | 'image-grant' | 'response'

export interface MediaFailureEvent {
  /** 触发出错的写入步骤。 */
  readonly stage: MediaFailureStage
  readonly status: number
  /** 期望的成功状态码；缺失表示不关心（非状态码类失败）。 */
  readonly expected?: readonly number[]
  /**
   * 出错的这张图。复现时用户常连点几次，多轮失败混在一起时 `index` 单独不足以对上
   * 「哪张图第几次尝试」；本地标识与槽标识各自只在拿得到时填，不臆造。
   */
  readonly image?: { readonly localImageId?: string, readonly imageId?: string }
  /** Hub 回的错误码（`ApiError.code`），缺失时为空。 */
  readonly code?: string
  /**
   * Hub 回的问题清单，逐项照抄 `details.issues`：
   * `key` 是字段名，`index` 是 `images` 的零基位置（只有配图相关拒绝才带）。
   * 不加工、不截断，与 `errMsg` 同一条原则——加工过的失败文本就失去了排查价值。
   */
  readonly issues?: readonly { readonly key?: string, readonly index?: number, readonly reason?: string }[]
}

// 构建时设置 VITE_PRECISION_SPEED_MEDIA_DIAGNOSTICS=1 才输出，默认关闭：
// 正式包不在用户设备上留调试输出。宿主测试以纯 Node 加载本模块时没有
// `import.meta.env`，先探测再读；两个分支同值，正式构建里整句折成 `false`。
export const mediaDiagnosticsEnabled: boolean = typeof import.meta.env === 'undefined'
  ? false
  : import.meta.env.VITE_PRECISION_SPEED_MEDIA_DIAGNOSTICS === '1'

/** 从 Hub 的错误回包里取出可读的明细；形状不符时返回空，不改写原值。 */
export function readErrorDetails(body: unknown): Pick<MediaFailureEvent, 'code' | 'issues'> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return {}
  }
  const { code, details } = body as { code?: unknown, details?: unknown }
  const issues = typeof details === 'object' && details !== null && !Array.isArray(details)
    ? (details as { issues?: unknown }).issues
    : undefined
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(Array.isArray(issues)
      ? {
          issues: issues.flatMap((issue) => {
            if (typeof issue !== 'object' || issue === null) {
              return []
            }
            const { key, index, reason } = issue as { key?: unknown, index?: unknown, reason?: unknown }
            return [{
              ...(typeof key === 'string' ? { key } : {}),
              ...(typeof index === 'number' ? { index } : {}),
              ...(typeof reason === 'string' ? { reason } : {}),
            }]
          }),
        }
      : {}),
  }
}

/**
 * 输出回包的字段结构（只记键名，不记任何值）。
 *
 * 用于「状态码正确但本地解析不认」的情况：字段少一个、多一个或换了名字，都会让解析器
 * 静默返回空结果，页面只显示「上传失败」。键名足以判断是哪种，而值里有 `uploadGrant`
 * 这类出站凭据，一律不写。
 */
export function reportResponseShape(stage: MediaFailureStage, body: unknown): void {
  if (!mediaDiagnosticsEnabled) {
    return
  }
  const keys = typeof body === 'object' && body !== null && !Array.isArray(body)
    ? Object.keys(body as Record<string, unknown>)
    : []
  const slots = typeof body === 'object' && body !== null && Array.isArray((body as { slots?: unknown }).slots)
    ? (body as { slots: unknown[] }).slots
    : []
  const first = slots[0]
  const slotKeys = typeof first === 'object' && first !== null ? Object.keys(first as Record<string, unknown>) : []
  // eslint-disable-next-line no-console -- 解析静默失败时唯一的线索，开关与理由见上方说明。
  console.error(`[media] ${stage} shape body=[${keys.join(',')}] slots=${slots.length} slot=[${slotKeys.join(',')}]`)
}

/**
 * 输出一条配图写入失败。只记录响应侧的事实，不带请求体：
 * 预留正文含 `uploadGrant`，那是出站凭据，不进日志。
 */
export function reportMediaFailure(event: MediaFailureEvent): void {
  if (!mediaDiagnosticsEnabled) {
    return
  }
  const code = event.code === undefined ? '' : ` code=${event.code}`
  const expected = event.expected === undefined ? '' : ` expected=${event.expected.join('|')}`
  const image = event.image === undefined
    ? ''
    : [event.image.localImageId === undefined ? undefined : `local=${event.image.localImageId}`, event.image.imageId === undefined ? undefined : `image=${event.image.imageId}`].filter(Boolean).join(' ')
  const target = image === '' ? '' : ` ${image}`
  const issues = (event.issues ?? [])
    .map(issue => `[${issue.index === undefined ? '-' : issue.index}] ${issue.key ?? '?'}/${issue.reason ?? '?'}`)
    .join(' ')
  // eslint-disable-next-line no-console -- 字段级拒绝的唯一线索，开关与理由见上方说明。
  console.error(`[media] ${event.stage} status=${event.status}${expected}${code}${target}${issues ? ` issues=${issues}` : ''}`)
}
