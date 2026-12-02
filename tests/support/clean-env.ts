import process from 'node:process'

/**
 * 编译产物会把 `import.meta.env.VITE_PRECISION_*` 固化成字面量，而 Vite 编译时自动加载
 * 根目录 `.env.local`（本机 Hub 联调配置）。验证「固定装配闭锁」的用例若依赖「环境里没有这些键」，
 * 本机存在 `.env.local` 时闭锁场景会被装配成联调场景，多出与联调环境相关的假失败（T52 记录的 10 个）。
 *
 * 键清单必须与源码读取面一致：新增 `import.meta.env.VITE_PRECISION_*` 时同步这里，
 * 用 `rg -n "import\\.meta\\.env\\.VITE_PRECISION" src/` 核对。清单里没有的键会被 `.env.local`
 * 悄悄注入回产物，闭锁用例重新变红。
 * 注意 `.env.local` 的键不在 `process.env` 里，因此只能逐个键显式置空，无法靠扫描进程环境兜底。
 */
export const VITE_PRECISION_ENV_KEYS = [
  'VITE_PRECISION_SPEED_HUB_TRUSTED',
  'VITE_PRECISION_SPEED_HUB_ORIGIN',
  'VITE_PRECISION_SPEED_HUB_APP',
  'VITE_PRECISION_SPEED_HUB_ENVIRONMENT',
  'VITE_PRECISION_SPEED_HUB_APP_ID',
  'VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS',
  'VITE_PRECISION_SPEED_TEST_MANIFEST',
  'VITE_PRECISION_SPEED_TEST_EGRESS',
  'VITE_PRECISION_SPEED_TEST_QUALIFICATION',
  'VITE_PRECISION_NETWORK_INFO_PUBLIC_IP',
  'VITE_PRECISION_CLOUD_ENV',
  'VITE_PRECISION_COMMUNITY_IMAGE_ORIGIN',
  'VITE_PRECISION_COMMUNITY_UPLOAD_ORIGIN',
  'VITE_PRECISION_AD_SPEED_TEST',
  'VITE_PRECISION_AD_RANKING',
  'VITE_PRECISION_AD_COMMUNITY',
  'VITE_PRECISION_AD_TOPIC',
  'VITE_PRECISION_AD_PUBLIC_POST',
  'VITE_PRECISION_AD_HISTORY',
  'VITE_PRECISION_AD_ABOUT',
] as const

/**
 * 在编译期间把这些键全部置空，返回后按原值恢复；`finally` 保证失败路径不漏污染后续用例。
 * 只包裹编译，测量与断言仍跑在调用方的环境语义里。
 */
export async function withoutPrecisionEnv<T>(run: () => Promise<T>): Promise<T> {
  const original = new Map(VITE_PRECISION_ENV_KEYS.map(key => [key, process.env[key]]))
  for (const key of original.keys()) {
    process.env[key] = ''
  }
  try {
    return await run()
  }
  finally {
    for (const [key, value] of original) {
      if (value === undefined) {
        delete process.env[key]
      }
      else {
        process.env[key] = value
      }
    }
  }
}
