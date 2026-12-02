/**
 * 分包根目录的唯一来源。
 *
 * `weapp-vite.config.ts` 与测试夹具配置（`tests/**` 下按需覆盖 transform 的配置）都从这里取，
 * 避免新增分包时只改主配置、夹具构建漏掉分包根，导致对应页面根本不产出。
 *
 * 目录约定见 `weapp-vite.config.ts` 的 `weapp.subPackages` 注释。
 */
export const weappSubPackages = {
  community: {},
  history: {},
  moderation: {},
}
