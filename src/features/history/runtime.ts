import { wechatSpeedHistoryStorage } from '../../platform/wechat/speed-history-storage'
import { rankingPublication } from '../ranking/ranking-services'
import { localSpeedHistory } from './local-runtime'
import { createHistoryPublication } from './publication'

export { rankingPublication }
export { speedUnitPreference } from './speed-unit-preference'
export const historyPublication = createHistoryPublication(wechatSpeedHistoryStorage, rankingPublication, localSpeedHistory)
export const speedHistory = historyPublication.history
