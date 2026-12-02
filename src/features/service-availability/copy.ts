/**
 * 后端整体不可用时的统一用户文案。
 *
 * 触发来源是 `WechatCloudError` 的 `not-configured`：构建缺少云环境标识，或宿主没有云能力。
 * 这是部署缺配置，不是产品上的「功能未开放」，所以既不暗示功能规划，也不承诺「稍后重试」——
 * 重试要等新构建带上配置才会变。同类降级文案统一从这里取，不要在各页面各写一份。
 */
export function serviceUnavailable(service: string): string {
  return `${service}服务暂不可用。`
}
