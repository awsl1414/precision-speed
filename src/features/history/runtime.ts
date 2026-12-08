import { wechatSpeedHistoryStorage } from '../../platform/wechat/speed-history-storage'
import { hubHistoryResults } from './hub-results-runtime'
import { createSpeedHistory } from './index'
import { localSpeedHistory } from './local-runtime'
import { createHistoryPublicationFlows } from './publication'

export { hubHistoryResults } from './hub-results-runtime'
export { speedUnitPreference } from './speed-unit-preference'

// 本机历史与 Hub 本人成绩严格分开：本机记录不携带远端版本，也没有可发布、可撤回的远端事实。
// 因此本机清除只写存储，不发远端请求；远端读删与上榜行权都走 hubHistoryResults。
export const speedHistory = createSpeedHistory(wechatSpeedHistoryStorage, undefined, localSpeedHistory)
export const historyPublication = createHistoryPublicationFlows({ results: hubHistoryResults })
