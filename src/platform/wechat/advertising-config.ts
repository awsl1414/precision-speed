import type { WechatInlineAdUnits } from './advertising'

export const wechatInlineAdUnits: WechatInlineAdUnits = {
  speedTest: import.meta.env.VITE_PRECISION_AD_SPEED_TEST ?? '',
  ranking: import.meta.env.VITE_PRECISION_AD_RANKING ?? '',
  community: import.meta.env.VITE_PRECISION_AD_COMMUNITY ?? '',
  topic: import.meta.env.VITE_PRECISION_AD_TOPIC ?? '',
  publicPost: import.meta.env.VITE_PRECISION_AD_PUBLIC_POST ?? '',
  history: import.meta.env.VITE_PRECISION_AD_HISTORY ?? '',
  about: import.meta.env.VITE_PRECISION_AD_ABOUT ?? '',
}
