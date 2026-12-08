import type { ConnectionType } from '../../src/features/speed-test/index.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { formatSignalStrength } from '../../src/features/network-info/index.ts'
import { createWechatNetwork, createWechatSpeedTestConnection } from '../../src/platform/wechat/network.ts'

type NetworkHost = ReturnType<Parameters<typeof createWechatNetwork>[0]>

/**
 * 一次成功的信号读取。`readSignal`/`readWifiSignal` 返回带状态的读取结果，
 * 不再是裸值或 `null`：读不到时的原因（未授权 / 定位未开 / Wi-Fi 未开 / 不完整）要能到页面。
 */
function strength(value: number, unit: '%' | 'dBm' = '%') {
  return { status: 'available', strength: { value, unit } } as const
}

/** 读不到信号强度，且没有可分类的原因（非真机平台、能力缺失或读取代次已作废）。 */
const noSignal = { status: 'unavailable' } as const

/** 真机上调用成功但强度不可读，或宿主报 `12010`：Wi-Fi 已连接，系统不提供强度。 */
const noStrength = { status: 'unavailable', reason: 'incomplete' } as const

function networkSample(networkType: string, signalStrength = 0) {
  return { networkType, signalStrength, hasSystemProxy: false, weakNet: false, errMsg: 'getNetworkType:ok' }
}

function wifiSample(signalStrength: number, BSSID = '9C:14:63:44:32:22') {
  return { wifi: { signalStrength, BSSID, SSID: '测试网络', frequency: 0, secure: true }, errMsg: 'getConnectedWifi:ok' }
}

function fixture(verify?: Parameters<typeof createWechatNetwork>[1]) {
  let platform = 'android'
  let sample = wifiSample(82)
  let currentNetwork = networkSample('wifi')
  let nativeListener: WechatMiniprogram.OnNetworkStatusChangeCallback | undefined
  const registered: WechatMiniprogram.OnNetworkStatusChangeCallback[] = []
  const clipboard: string[] = []
  const host = {
    getNetworkType: ({ success }: WechatMiniprogram.GetNetworkTypeOption) => success?.(currentNetwork as WechatMiniprogram.GetNetworkTypeSuccessCallbackResult),
    getDeviceInfo: () => ({ platform }),
    startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
    getConnectedWifi: ({ partialInfo, success }: WechatMiniprogram.GetConnectedWifiOption) => {
      assert.equal(partialInfo, false)
      success?.(sample)
    },
    getLocalIPAddress: ({ success }: WechatMiniprogram.GetLocalIPAddressOption) => success?.({
      localip: 'fd12:3456:789a:1:1234:5678:9abc:def0',
      netmask: '',
      errMsg: 'getLocalIPAddress:ok',
    }),
    setClipboardData: ({ data, success }: WechatMiniprogram.SetClipboardDataOption) => {
      clipboard.push(data)
      success?.({ errMsg: 'setClipboardData:ok' })
    },
    onNetworkStatusChange: (listener: WechatMiniprogram.OnNetworkStatusChangeCallback) => {
      nativeListener = listener
      registered.push(listener)
    },
    offNetworkStatusChange: (listener: WechatMiniprogram.OnNetworkStatusChangeCallback) => {
      assert.equal(listener, nativeListener)
      nativeListener = undefined
    },
  }
  return {
    network: createWechatNetwork(() => host as unknown as NetworkHost, verify),
    host,
    registered,
    clipboard,
    isListening: () => nativeListener !== undefined,
    networkChanged: (networkType: WechatMiniprogram.OnNetworkStatusChangeListenerResult['networkType'], isConnected = true) => {
      nativeListener?.({ networkType, isConnected })
    },
    setPlatform: (value: string) => { platform = value },
    setNetworkSample: (type: string, strength?: number) => { currentNetwork = networkSample(type, strength) },
    setWifiSample: (strength: number, identity?: string) => { sample = wifiSample(strength, identity) },
  }
}

test('测速专用订阅只读制式，独立处理宿主事件、晚回调和解绑', async () => {
  const { host, registered, networkChanged, isListening } = fixture()
  let reply: WechatMiniprogram.GetNetworkTypeOption['success']
  host.getNetworkType = ({ success }) => {
    reply = success
  }
  host.startWifi = () => assert.fail('测速不得开启 Wi-Fi 读取')
  host.getConnectedWifi = () => assert.fail('测速不得读取 Wi-Fi 身份')
  host.getLocalIPAddress = () => assert.fail('测速不得读取局域网地址')
  const connection = createWechatSpeedTestConnection(() => host as unknown as NetworkHost)
  const events: ConnectionType[] = []
  const unsubscribe = connection.subscribeConnection(type => events.push(type))
  const reading = connection.readConnection()
  networkChanged('wifi', false)
  reply?.(networkSample('wifi') as WechatMiniprogram.GetNetworkTypeSuccessCallbackResult)
  assert.equal(await reading, 'offline')
  networkChanged('wifi')
  networkChanged('wifi')
  assert.deepEqual(events, ['offline', 'wifi', 'wifi'])
  unsubscribe()
  unsubscribe()
  registered[0]({ networkType: '4g', isConnected: true })
  assert.deepEqual(events, ['offline', 'wifi', 'wifi'])
  assert.equal(isListening(), false)
})

test('一次原生监听向所有订阅者报告断网、重连及相同制式事件', async () => {
  const { network, networkChanged, isListening, registered, setNetworkSample } = fixture()
  assert.equal(await network.readConnection(), 'wifi')
  const speed: ConnectionType[] = []
  const details: ConnectionType[] = []
  const stopSpeed = network.subscribeConnection(type => speed.push(type))
  const stopDetails = network.subscribeConnection(type => details.push(type))
  assert.equal(registered.length, 1)
  assert.deepEqual(speed, [])

  networkChanged('wifi', false)
  networkChanged('wifi')
  networkChanged('wifi')
  networkChanged('4g')
  assert.deepEqual(speed, ['offline', 'wifi', 'wifi', '4g'])
  assert.deepEqual(details, speed)

  stopDetails()
  assert.equal(isListening(), true)
  networkChanged('5g')
  assert.equal(speed.at(-1), '5g')
  assert.equal(details.at(-1), '4g')
  stopSpeed()
  assert.equal(isListening(), false)
  registered[0]!({ networkType: 'none', isConnected: false })
  assert.equal(speed.at(-1), '5g')

  setNetworkSample('none')
  assert.equal(await network.readConnection(), 'offline')
  setNetworkSample('unexpected')
  assert.equal(await network.readConnection(), 'unknown')
})

test('查询网络类型期间若收到事件，迟到的微信快照不能回退类型', async () => {
  const { network, host, networkChanged } = fixture()
  let reply: WechatMiniprogram.GetNetworkTypeOption['success']
  host.getNetworkType = ({ success }) => {
    reply = success
  }
  const stop = network.subscribeConnection(() => {})
  const reading = network.readConnection()
  networkChanged('none', false)
  reply?.(networkSample('wifi') as WechatMiniprogram.GetNetworkTypeSuccessCallbackResult)
  assert.equal(await reading, 'offline')
  stop()
})

test('断网处理时立即重启的新订阅从下一次连接变化开始接收事件', () => {
  const { network, networkChanged } = fixture()
  const nextChanges: ConnectionType[] = []
  let stopNext: (() => void) | undefined
  const stopPrevious = network.subscribeConnection(() => {
    stopPrevious()
    stopNext = network.subscribeConnection(type => nextChanges.push(type))
  })
  networkChanged('none', false)
  assert.deepEqual(nextChanges, [])
  networkChanged('wifi')
  assert.deepEqual(nextChanges, ['wifi'])
  stopNext?.()
})

test('完整 Wi-Fi 快照中可观测的 BSSID 变化也报告同类型切换，不报告重复值和占位值', async () => {
  const { network, setWifiSample } = fixture()
  const changes: ConnectionType[] = []
  const stop = network.subscribeConnection(type => changes.push(type))
  assert.deepEqual(await network.readWifiSignal(), strength(82, '%'))
  setWifiSample(81, '9c:14:63:44:32:22')
  assert.deepEqual(await network.readWifiSignal(), strength(81, '%'))
  setWifiSample(80, '02:00:00:00:00:00')
  assert.deepEqual(await network.readWifiSignal(), strength(80, '%'))
  assert.deepEqual(changes, [])

  setWifiSample(74, '9c:14:63:44:32:23')
  assert.deepEqual(await network.readWifiSignal(), noSignal)
  assert.deepEqual(changes, ['wifi'])
  assert.deepEqual(await network.readWifiSignal(), strength(74, '%'))
  assert.deepEqual(changes, ['wifi'])
  stop()
})

test('老连接的 Wi-Fi 回调晚到时不会覆盖新连接的身份', async () => {
  const { network, host, networkChanged } = fixture()
  const requests: WechatMiniprogram.GetConnectedWifiOption[] = []
  host.getConnectedWifi = (options) => {
    requests.push(options)
  }
  const changes: ConnectionType[] = []
  const stop = network.subscribeConnection(type => changes.push(type))
  const previous = network.readWifiSignal()
  await new Promise<void>(resolve => setImmediate(resolve))
  networkChanged('none', false)
  networkChanged('wifi')
  const next = network.readWifiSignal()
  await new Promise<void>(resolve => setImmediate(resolve))
  requests[1]!.success?.(wifiSample(49, '9c:14:63:44:32:23'))
  assert.deepEqual(await next, strength(49, '%'))
  requests[0]!.success?.(wifiSample(94, '9c:14:63:44:32:22'))
  assert.deepEqual(await previous, noSignal)
  assert.deepEqual(changes, ['offline', 'wifi'])
  stop()
})

test('按 Android 和 iOS 量程归一 Wi-Fi 百分比，超量程与无法判定的零按系统未提供分类', async () => {
  const { network, setPlatform, setWifiSample } = fixture()
  assert.deepEqual(await network.readSignal('wifi'), strength(82, '%'))
  setWifiSample(0)
  assert.deepEqual(await network.readSignal('wifi'), strength(0, '%'))
  setWifiSample(101)
  assert.deepEqual(await network.readSignal('wifi'), noStrength)

  setPlatform('ios')
  setWifiSample(0.815)
  assert.deepEqual(await network.readSignal('wifi'), strength(81.5, '%'))
  setWifiSample(0)
  assert.deepEqual(await network.readSignal('wifi'), noStrength, 'iOS 的零无法区分实测零与未读到，按系统未提供分类')
  setWifiSample(82)
  assert.deepEqual(await network.readSignal('wifi'), noStrength)
  setPlatform('devtools')
  assert.deepEqual(await network.readSignal('wifi'), noSignal, '开发者工具没有实测强度，保持无原因的暂不可用')
})

test('Wi-Fi 强度按平台契约判读：Android 0～100 原样为百分比，iOS 0～1 乘 100，其余不可读', async () => {
  const { network, setPlatform, setWifiSample } = fixture()

  setPlatform('devtools')
  setWifiSample(55)
  assert.deepEqual(await network.readSignal('wifi'), noSignal, '开发者工具没有实测 Wi-Fi 强度')

  // 官方 `WifiInfo.signalStrength`：安卓 0～100（即百分比），iOS 0～1，值越大越强。
  // 真机上读不到可解释的值一律按「系统未提供」分类，不再落到无原因的暂不可用。
  const samples = [
    { platform: 'android', raw: 0, expected: strength(0, '%') },
    { platform: 'android', raw: 1, expected: strength(1, '%') },
    { platform: 'android', raw: 55, expected: strength(55, '%') },
    { platform: 'android', raw: 100, expected: strength(100, '%') },
    { platform: 'android', raw: -1, expected: noStrength },
    { platform: 'android', raw: 100.1, expected: noStrength },
    { platform: 'android', raw: Number.NaN, expected: noStrength },
    { platform: 'android', raw: Number.POSITIVE_INFINITY, expected: noStrength },
    { platform: 'ios', raw: 0, expected: noStrength },
    { platform: 'ios', raw: 0.005, expected: strength(0.5, '%') },
    { platform: 'ios', raw: 0.5, expected: strength(50, '%') },
    { platform: 'ios', raw: 1, expected: strength(100, '%') },
    { platform: 'ios', raw: 1.5, expected: noStrength },
    { platform: 'ios', raw: -1, expected: noStrength },
  ] as const
  for (const { platform, raw, expected } of samples) {
    setPlatform(platform)
    setWifiSample(raw)
    assert.deepEqual(await network.readSignal('wifi'), expected, `${platform} 的原生值 ${raw}`)
  }
})

test('成功回执缺少强度字段或只有部分信息时按系统未提供分类，不落到无原因的暂不可用', async () => {
  // 官方 WifiInfo 注释：`partialInfo: true` 时 Android 只返回 SSID、iOS 只返回 SSID 与 BSSID。
  // 这正是真机上「调用成功却没有 signalStrength」的形状，必须给出可分类结论。
  const partial = { wifi: { SSID: '测试网络' }, errMsg: 'getConnectedWifi:ok' }
  const missing = { wifi: { BSSID: '9C:14:63:44:32:22', SSID: '测试网络', frequency: 0, secure: true }, errMsg: 'getConnectedWifi:ok' }
  for (const platform of ['android', 'ios'] as const) {
    for (const sample of [partial, missing]) {
      const network = createWechatNetwork(() => ({
        startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
        getConnectedWifi: ({ success }: WechatMiniprogram.GetConnectedWifiOption) => success?.(sample as unknown as WechatMiniprogram.GetConnectedWifiSuccessCallbackResult),
        getDeviceInfo: () => ({ platform }),
      }) as unknown as NetworkHost)
      assert.deepEqual(await network.readWifiSignal(), noStrength, `${platform} 的成功回执没有可用强度`)
    }
  }
})

test('Wi-Fi 读取始终请求完整 WifiInfo：partialInfo 固定为 false', async () => {
  const requested: (boolean | undefined)[] = []
  const network = createWechatNetwork(() => ({
    startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
    getConnectedWifi: ({ partialInfo, success }: WechatMiniprogram.GetConnectedWifiOption) => {
      requested.push(partialInfo)
      success?.(wifiSample(70))
    },
    getDeviceInfo: () => ({ platform: 'android' }),
  }) as unknown as NetworkHost)
  assert.deepEqual(await network.readWifiSignal(), strength(70))
  assert.deepEqual(requested, [false], '部分信息不含 signalStrength，不能用来规避 12010')
})

test('Wi-Fi 百分比格式化区分精确零、低于 1% 的正值与常规读数', async () => {
  const { network, setPlatform, setWifiSample } = fixture()
  const cases = [
    { platform: 'android', raw: 0, display: '0%' },
    { platform: 'android', raw: 0.4, display: '<1%' },
    { platform: 'android', raw: 1, display: '1%' },
    { platform: 'android', raw: 82, display: '82%' },
    { platform: 'ios', raw: 0.004, display: '<1%' },
    { platform: 'ios', raw: 0.009, display: '<1%' },
    { platform: 'ios', raw: 0.01, display: '1%' },
    { platform: 'ios', raw: 0.815, display: '82%' },
  ]
  for (const { platform, raw, display } of cases) {
    setPlatform(platform)
    setWifiSample(raw)
    const reading = await network.readSignal('wifi')
    assert.equal(reading.status, 'available', `${platform} 的原生值 ${raw} 应可读`)
    if (reading.status === 'available') {
      assert.equal(formatSignalStrength(reading.strength), display)
    }
  }
})

test('蜂窝 dBm 默认按真机量程校验，占位值、离群值和开发者工具不显示', async () => {
  const live = fixture()
  live.setNetworkSample('5g', -94)
  assert.equal(await live.network.readConnection(), '5g')
  assert.deepEqual(await live.network.readSignal('5g'), strength(-94, 'dBm'))
  assert.deepEqual(await live.network.readSignal('4g'), noSignal)
  for (const placeholder of [0, 99, -141, -999]) {
    live.setNetworkSample('5g', placeholder)
    assert.deepEqual(await live.network.readSignal('5g'), noSignal, `占位值 ${placeholder} 不能当实测强度`)
  }
  live.setNetworkSample('5g', -94)
  live.setPlatform('devtools')
  assert.deepEqual(await live.network.readSignal('5g'), noSignal, '开发者工具没有实测蜂窝强度')

  const verified = fixture((platform, value) => platform === 'android' && value >= -140)
  verified.setNetworkSample('5g', -94)
  assert.deepEqual(await verified.network.readSignal('5g'), strength(-94, 'dBm'))
})

test('缺失原生接口时字段降级，局域网读取和完整地址剪贴板保持独立', async () => {
  const missing = createWechatNetwork(() => ({}))
  assert.equal(await missing.readConnection(), 'unknown')
  assert.deepEqual(await missing.readWifiSignal(), noSignal)
  assert.deepEqual(await missing.readLocalIp(), { status: 'unsupported' })
  await assert.rejects(missing.copyText('192.0.2.24'), /剪贴板暂不可用/)
  missing.subscribeConnection(() => assert.fail())()

  const { network, clipboard } = fixture()
  const address = 'fd12:3456:789a:1:1234:5678:9abc:def0'
  assert.deepEqual(await network.readLocalIp(), { status: 'available', address })
  await network.copyText(address)
  assert.deepEqual(clipboard, [address])
})

test('局域网回执区分接口缺失、调用 fail 与空串，每次读取只调用一次宿主接口', async () => {
  const failures: { operation: string, status: string, errMsg?: string }[] = []
  const { host } = fixture()
  const network = createWechatNetwork(
    () => host as unknown as NetworkHost,
    undefined,
    (operation, failure) => failures.push({ operation, ...failure }),
  )

  host.getLocalIPAddress = ({ success }: WechatMiniprogram.GetLocalIPAddressOption) => success?.({
    localip: ' 192.168.1.4 ',
    netmask: '',
    errMsg: 'getLocalIPAddress:ok',
  })
  assert.deepEqual(await network.readLocalIp(), { status: 'available', address: '192.168.1.4' })
  assert.deepEqual(failures, [])

  let calls = 0
  host.getLocalIPAddress = ({ success }: WechatMiniprogram.GetLocalIPAddressOption) => {
    calls++
    success?.({ localip: '', netmask: '', errMsg: 'getLocalIPAddress:ok' })
  }
  assert.deepEqual(await network.readLocalIp(), { status: 'empty' })
  assert.equal(calls, 1, '空串是本次回执的结论，不自动重试')
  assert.deepEqual(failures, [{ operation: 'getLocalIPAddress', status: 'empty' }])

  calls = 0
  host.getLocalIPAddress = ({ fail }: WechatMiniprogram.GetLocalIPAddressOption) => {
    calls++
    fail?.({ errMsg: 'getLocalIPAddress:fail 系统错误' })
  }
  assert.deepEqual(await network.readLocalIp(), { status: 'failed', errMsg: 'getLocalIPAddress:fail 系统错误' })
  assert.equal(calls, 1, 'fail 后不重试，如实上报本次 errMsg')
  assert.deepEqual(failures.at(-1), { operation: 'getLocalIPAddress', status: 'failed', errMsg: 'getLocalIPAddress:fail 系统错误' })
})

test('首轮回执就是结论：首轮与次轮错误码不同时也不被第二次覆盖', async () => {
  const failures: unknown[] = []
  const { host } = fixture()
  const network = createWechatNetwork(
    () => host as unknown as NetworkHost,
    undefined,
    (operation, failure) => failures.push({ operation, ...failure }),
  )
  let calls = 0
  host.getLocalIPAddress = ({ fail }: WechatMiniprogram.GetLocalIPAddressOption) => {
    calls++
    fail?.({
      errMsg: calls === 1 ? 'getLocalIPAddress:fail gps not turned on' : 'getLocalIPAddress:fail can\'t gain current wifi',
      errCode: calls === 1 ? 12006 : 12010,
    } as unknown as WechatMiniprogram.GeneralCallbackResult)
  }
  assert.deepEqual(await network.readLocalIp(), { status: 'failed', errMsg: 'getLocalIPAddress:fail gps not turned on' })
  assert.equal(calls, 1, '不发起第二次调用')
  assert.deepEqual(failures.at(-1), {
    operation: 'getLocalIPAddress',
    status: 'failed',
    errMsg: 'getLocalIPAddress:fail gps not turned on',
    errCode: 12006,
  }, '诊断保留首轮错误码，不被重试后的回执替换')
})

function recorder() {
  const reports: unknown[] = []
  const report: Parameters<typeof createWechatNetwork>[2] = (operation, failure) => {
    reports.push({ operation, ...failure })
  }
  return { reports, report }
}

test('局域网失败回执的错误码只进诊断，页面形态只带 errMsg', async () => {
  const failures: unknown[] = []
  const { host } = fixture()
  const network = createWechatNetwork(
    () => host as unknown as NetworkHost,
    undefined,
    (operation, failure) => failures.push({ operation, ...failure }),
  )

  host.getLocalIPAddress = ({ fail }: WechatMiniprogram.GetLocalIPAddressOption) => fail?.({
    errMsg: 'getLocalIPAddress:fail 系统错误',
    errCode: 12010,
  } as unknown as WechatMiniprogram.GeneralCallbackResult)
  const reading = await network.readLocalIp()
  assert.deepEqual(reading, { status: 'failed', errMsg: 'getLocalIPAddress:fail 系统错误' })
  assert.equal('errCode' in reading, false, '页面形态不消费错误码')
  assert.deepEqual(failures.at(-1), {
    operation: 'getLocalIPAddress',
    status: 'failed',
    errMsg: 'getLocalIPAddress:fail 系统错误',
    errCode: 12010,
  })

  // 宿主只回错误码、不回文案时同样保留错误码，不因 errMsg 为空而丢掉唯一线索。
  host.getLocalIPAddress = ({ fail }: WechatMiniprogram.GetLocalIPAddressOption) => fail?.({
    errMsg: '',
    errCode: 12010,
  } as unknown as WechatMiniprogram.GeneralCallbackResult)
  assert.deepEqual(await network.readLocalIp(), { status: 'failed', errMsg: '' })
  assert.deepEqual(failures.at(-1), { operation: 'getLocalIPAddress', status: 'failed', errMsg: '', errCode: 12010 })
})

test('局域网成功回执没有可用地址时判 empty，非字符串与缺失字段都不构造地址', async () => {
  const failures: unknown[] = []
  const { host } = fixture()
  const network = createWechatNetwork(
    () => host as unknown as NetworkHost,
    undefined,
    (operation, failure) => failures.push({ operation, ...failure }),
  )

  const addresses = [
    { localip: 192, reason: '非字符串' },
    { localip: '   ', reason: '全空白' },
    { reason: '缺字段' },
  ]
  for (const { localip, reason } of addresses) {
    let calls = 0
    host.getLocalIPAddress = ({ success }: WechatMiniprogram.GetLocalIPAddressOption) => {
      calls++
      success?.({ localip, netmask: '', errMsg: 'getLocalIPAddress:ok' } as unknown as WechatMiniprogram.GetLocalIPAddressSuccessCallbackResult)
    }
    assert.deepEqual(await network.readLocalIp(), { status: 'empty' }, reason)
    assert.equal(calls, 1, `${reason}：空值就是本次结论，不重试`)
    assert.deepEqual(failures.at(-1), { operation: 'getLocalIPAddress', status: 'empty' }, reason)
  }
})

test('制式读取按宿主回执区分能力缺失、调用失败、返回空值与成功', async () => {
  const { reports, report } = recorder()

  const ok = createWechatNetwork(() => ({
    getNetworkType: ({ success }: WechatMiniprogram.GetNetworkTypeOption) => success?.(networkSample('5g') as WechatMiniprogram.GetNetworkTypeSuccessCallbackResult),
  }) as unknown as NetworkHost, undefined, report)
  assert.equal(await ok.readConnection(), '5g')
  assert.deepEqual(reports, [], '成功回执不上报')

  const unsupported = createWechatNetwork(() => ({}), undefined, report)
  assert.equal(await unsupported.readConnection(), 'unknown')
  assert.deepEqual(reports.at(-1), { operation: 'getNetworkType', status: 'unsupported' })

  const failed = createWechatNetwork(() => ({
    getNetworkType: ({ fail }: WechatMiniprogram.GetNetworkTypeOption) => fail?.({ errMsg: 'getNetworkType:fail 系统错误' }),
  }) as unknown as NetworkHost, undefined, report)
  assert.equal(await failed.readConnection(), 'unknown')
  assert.deepEqual(reports.at(-1), { operation: 'getNetworkType', status: 'failed', errMsg: 'getNetworkType:fail 系统错误' })

  const empty = createWechatNetwork(() => ({
    getNetworkType: ({ success }: WechatMiniprogram.GetNetworkTypeOption) => success?.(networkSample('') as WechatMiniprogram.GetNetworkTypeSuccessCallbackResult),
  }) as unknown as NetworkHost, undefined, report)
  assert.equal(await empty.readConnection(), 'unknown')
  assert.deepEqual(reports.at(-1), { operation: 'getNetworkType', status: 'empty' })
})

test('Wi-Fi 强度读取按四态区分能力缺失、调用失败、返回空值与成功', async () => {
  const { reports, report } = recorder()

  const ok = createWechatNetwork(() => ({
    startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
    getConnectedWifi: ({ success }: WechatMiniprogram.GetConnectedWifiOption) => success?.(wifiSample(82)),
    getDeviceInfo: () => ({ platform: 'android' }),
  }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await ok.readWifiSignal(), strength(82, '%'))
  assert.deepEqual(reports, [], '成功回执不上报')

  const noStart = createWechatNetwork(() => ({ getConnectedWifi: () => {} }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await noStart.readWifiSignal(), noSignal)
  assert.deepEqual(reports.at(-1), { operation: 'startWifi', status: 'unsupported' })

  const noConnected = createWechatNetwork(() => ({ startWifi: () => {} }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await noConnected.readWifiSignal(), noSignal)
  assert.deepEqual(reports.at(-1), { operation: 'getConnectedWifi', status: 'unsupported' })

  const startFailed = createWechatNetwork(() => ({
    startWifi: ({ fail }: WechatMiniprogram.StartWifiOption) => fail?.({ errMsg: 'startWifi:fail 系统错误' }),
    getConnectedWifi: () => assert.fail('startWifi 失败后不应继续读取 Wi-Fi'),
  }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await startFailed.readWifiSignal(), noSignal)
  assert.deepEqual(reports.at(-1), { operation: 'startWifi', status: 'failed', errMsg: 'startWifi:fail 系统错误' })

  const wifiFailed = createWechatNetwork(() => ({
    startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
    getConnectedWifi: ({ fail }: WechatMiniprogram.GetConnectedWifiOption) => fail?.({ errMsg: 'getConnectedWifi:fail 未开启 Wi-Fi' }),
  }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await wifiFailed.readWifiSignal(), noSignal)
  assert.deepEqual(reports.at(-1), { operation: 'getConnectedWifi', status: 'failed', errMsg: 'getConnectedWifi:fail 未开启 Wi-Fi' })

  const wifiEmpty = createWechatNetwork(() => ({
    startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
    getConnectedWifi: ({ success }: WechatMiniprogram.GetConnectedWifiOption) => success?.({ errMsg: 'getConnectedWifi:ok' }),
  }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await wifiEmpty.readWifiSignal(), noSignal)
  assert.deepEqual(reports.at(-1), { operation: 'getConnectedWifi', status: 'empty' })
})

test('Wi-Fi 失败按能力归属：startWifi 的错码不记到 getConnectedWifi，后者保留自己的错码', async () => {
  const { reports, report } = recorder()

  // startWifi 专属失败链（12005 仅安卓出现）。整条读取判失败，且不得继续调用 getConnectedWifi。
  const startFailed = createWechatNetwork(() => ({
    startWifi: ({ fail }: WechatMiniprogram.StartWifiOption) => fail?.({ errMsg: 'startWifi:fail', errCode: 12005 } as unknown as WechatMiniprogram.GeneralCallbackResult),
    getConnectedWifi: () => assert.fail('startWifi 失败后不得读取 Wi-Fi'),
  }) as unknown as NetworkHost, undefined, report)
  assert.deepEqual(await startFailed.readWifiSignal(), { status: 'unavailable', reason: 'wifi-off' })
  assert.deepEqual(reports.at(-1), { operation: 'startWifi', status: 'failed', errMsg: 'startWifi:fail', errCode: 12005 })

  // getConnectedWifi 的官方错码归到它自己，并按「用户能做什么」分类：
  // 12005 → 开 Wi-Fi，12006 → 开定位，12010 → 刷新重试；12000（未 init）没有可执行下一步，不给分类。
  const wifiFailures = [
    [12000, 'getConnectedWifi:fail not init', { status: 'unavailable' }],
    [12005, 'getConnectedWifi:fail wifi not turned on', { status: 'unavailable', reason: 'wifi-off' }],
    [12006, 'getConnectedWifi:fail gps not turned on', { status: 'unavailable', reason: 'location-off' }],
    [12010, 'getConnectedWifi:fail can\'t gain current wifi', { status: 'unavailable', reason: 'incomplete' }],
  ] as const
  for (const [errCode, errMsg, expected] of wifiFailures) {
    const wifiFailed = createWechatNetwork(() => ({
      startWifi: ({ success }: WechatMiniprogram.StartWifiOption) => success?.({ errMsg: 'startWifi:ok' }),
      getConnectedWifi: ({ fail }: WechatMiniprogram.GetConnectedWifiOption) => fail?.({ errMsg, errCode } as unknown as WechatMiniprogram.GeneralCallbackResult),
    }) as unknown as NetworkHost, undefined, report)
    assert.deepEqual(await wifiFailed.readWifiSignal(), expected, `errCode ${errCode} 的分类`)
    assert.deepEqual(reports.at(-1), { operation: 'getConnectedWifi', status: 'failed', errMsg, errCode })
  }
})

test('剪贴板写入按四态区分能力缺失、宿主拒绝与成功', async () => {
  const { reports, report } = recorder()

  const missing = createWechatNetwork(() => ({}), undefined, report)
  await assert.rejects(missing.copyText('192.0.2.24'), /剪贴板暂不可用/)
  assert.deepEqual(reports.at(-1), { operation: 'setClipboardData', status: 'unsupported' })

  const denied = createWechatNetwork(() => ({
    setClipboardData: ({ fail }: WechatMiniprogram.SetClipboardDataOption) => fail?.({ errMsg: 'setClipboardData:fail 系统限制' }),
  }) as unknown as NetworkHost, undefined, report)
  await assert.rejects(denied.copyText('192.0.2.24'), /setClipboardData:fail 系统限制/)
  assert.deepEqual(reports.at(-1), { operation: 'setClipboardData', status: 'failed', errMsg: 'setClipboardData:fail 系统限制' })

  const copied: string[] = []
  const ok = createWechatNetwork(() => ({
    setClipboardData: ({ data, success }: WechatMiniprogram.SetClipboardDataOption) => {
      copied.push(data)
      success?.({ errMsg: 'setClipboardData:ok' })
    },
  }) as unknown as NetworkHost, undefined, report)
  await ok.copyText('192.0.2.24')
  assert.deepEqual(copied, ['192.0.2.24'])
  assert.equal(reports.length, 2, '成功回执不追加诊断')
})
