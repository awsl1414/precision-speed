import type { CloudRequestV1 } from './index.ts'

export const wechatBusinessRequestField = 'precisionBusinessRequest'

export interface WechatBusinessEnvelope {
  [wechatBusinessRequestField]: CloudRequestV1
}
