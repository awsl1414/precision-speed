import { wechatSpeedHistoryStorage } from '../../platform/wechat/speed-history-storage.ts'
import { createLocalSpeedHistory } from './index.ts'

export const localSpeedHistory = createLocalSpeedHistory(wechatSpeedHistoryStorage)
