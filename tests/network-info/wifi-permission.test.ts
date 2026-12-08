import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWechatNetwork } from '../../src/platform/wechat/network.ts'
import { ensureWifiLocationPermission } from '../../src/platform/wechat/wifi-permission.ts'

type PermissionHost = Parameters<typeof ensureWifiLocationPermission>[0] extends () => infer H ? H : never
type NetworkHost = ReturnType<Parameters<typeof createWechatNetwork>[0]>

function recorder() {
  const reports: unknown[] = []
  return {
    reports,
    report: (operation: string, failure: unknown) => {
      reports.push({ operation, ...(failure as object) })
    },
  }
}

function settingHost(authSetting: Record<string, boolean> | undefined, authorize?: () => void) {
  return {
    getSetting: ({ success }: WechatMiniprogram.GetSettingOption) => success?.({
      authSetting,
      subscriptionsSetting: { mainSwitch: false, itemSettings: {} },
      errMsg: 'getSetting:ok',
    } as unknown as WechatMiniprogram.GetSettingSuccessCallbackResult),
    ...(authorize ? { authorize } : {}),
  }
}

test('已授权时直接放行，不重复调用 authorize', async () => {
  let authorizations = 0
  const host = settingHost({ 'scope.userLocation': true }, () => {
    authorizations++
  })
  assert.equal(await ensureWifiLocationPermission(() => host as unknown as PermissionHost), 'granted')
  assert.equal(authorizations, 0)
})

test('未决定时调用 authorize：成功即放行，失败给出 denied 并保留宿主原文', async () => {
  const { reports, report } = recorder()
  const granted = settingHost({}, () => {})
  granted.authorize = (({ success }: WechatMiniprogram.AuthorizeOption) => success?.({ errMsg: 'authorize:ok' })) as never
  assert.equal(await ensureWifiLocationPermission(() => granted as unknown as PermissionHost, report), 'granted')
  assert.deepEqual(reports, [], '授权成功不需要诊断')

  const denied = settingHost({}, () => {})
  denied.authorize = (({ fail }: WechatMiniprogram.AuthorizeOption) => fail?.({
    errMsg: 'authorize:fail auth deny',
    errCode: 100,
  } as unknown as WechatMiniprogram.GeneralCallbackResult)) as never
  assert.equal(await ensureWifiLocationPermission(() => denied as unknown as PermissionHost, report), 'denied')
  assert.deepEqual(reports.at(-1), { operation: 'authorize', status: 'failed', errMsg: 'authorize:fail auth deny', errCode: 100 })
})

test('已明确拒绝时不再调用 authorize（会被立即拒绝且不弹窗）', async () => {
  let authorizations = 0
  const host = settingHost({ 'scope.userLocation': false }, () => {
    authorizations++
  })
  assert.equal(await ensureWifiLocationPermission(() => host as unknown as PermissionHost), 'denied')
  assert.equal(authorizations, 0)
})

test('查不出权限时按未知继续，且不为能力缺失留诊断', async () => {
  const { reports, report } = recorder()
  // 旧基础库没有 getSetting：查不出不等于没有权限，读取照常进行。
  assert.equal(await ensureWifiLocationPermission(() => ({} as unknown as PermissionHost), report), 'unknown')
  // 有 getSetting 但没 authorize：同样按未知继续。
  assert.equal(await ensureWifiLocationPermission(() => settingHost({}) as unknown as PermissionHost, report), 'unknown')
  assert.deepEqual(reports, [], '能力缺失是可降级的正常情况，不产生诊断')
})

test('getSetting 调用失败按未知继续，但保留宿主原文供排查', async () => {
  const { reports, report } = recorder()
  const host = {
    getSetting: ({ fail }: WechatMiniprogram.GetSettingOption) => fail?.({ errMsg: 'getSetting:fail 系统错误' }),
  }
  assert.equal(await ensureWifiLocationPermission(() => host as unknown as PermissionHost, report), 'unknown')
  assert.deepEqual(reports.at(-1), { operation: 'getSetting', status: 'failed', errMsg: 'getSetting:fail 系统错误' })
})

test('权限被拒时不发起 Wi-Fi 读取，也不调用 startWifi', async () => {
  const host = {
    getSetting: ({ success }: WechatMiniprogram.GetSettingOption) => success?.({
      authSetting: { 'scope.userLocation': false },
      errMsg: 'getSetting:ok',
    } as unknown as WechatMiniprogram.GetSettingSuccessCallbackResult),
    startWifi: () => assert.fail('权限被拒时不得调用 startWifi'),
    getConnectedWifi: () => assert.fail('权限被拒时不得读取 Wi-Fi'),
    getDeviceInfo: () => ({ platform: 'android' }),
  }
  const network = createWechatNetwork(() => host as unknown as NetworkHost)
  assert.deepEqual(await network.readWifiSignal(), { status: 'unavailable', reason: 'permission-denied' })
})

test('授权通过后照常读取 Wi-Fi，权限查询不改变读数', async () => {
  const host = {
    getSetting: ({ success }: WechatMiniprogram.GetSettingOption) => success?.({
      authSetting: { 'scope.userLocation': true },
      errMsg: 'getSetting:ok',
    } as unknown as WechatMiniprogram.GetSettingSuccessCallbackResult),
    startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
    getConnectedWifi: ({ success }: WechatMiniprogram.GetConnectedWifiOption) => success?.({
      wifi: { signalStrength: 82, BSSID: '9C:14:63:44:32:22', SSID: '测试网络', frequency: 0, secure: true },
      errMsg: 'getConnectedWifi:ok',
    }),
    getDeviceInfo: () => ({ platform: 'android' }),
  }
  const network = createWechatNetwork(() => host as unknown as NetworkHost)
  assert.deepEqual(await network.readWifiSignal(), { status: 'available', strength: { value: 82, unit: '%' } })
})
