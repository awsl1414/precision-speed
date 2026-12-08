/**
 * Hub 契约 1.9 的 `CursorPage<T>`：分页读取的唯一形状。
 *
 * 旧云信封的 `CloudPageV1` 随旧云类型链一并删除；字段名与契约一致，页面游标是不透明字符串，
 * 各端口自己维护句柄映射。这里只声明形状，不做解析——解析仍由各端口的守卫负责。
 */
export interface CursorPage<T> {
  readonly items: readonly T[]
  readonly nextCursor: string | null
  readonly asOfMs: number
}
