import type { LocalIpReading, NetworkDetails, NetworkSummary, PublicIpSource, SignalReading } from '../../src/features/network-info/index.ts'
import type { ConnectionType } from '../../src/features/speed-test/index.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { createNetworkInformation, formatLocalIpField, formatNetworkSummary, formatPublicIpField, formatSignalFailureHint, initialNetworkDetails } from '../../src/features/network-info/index.ts'
import { readIpAddress } from '../../src/features/network-info/ip-address.ts'

function localAddress(address: string): LocalIpReading {
  return { status: 'available', address }
}

/** 一次成功的信号读取；`readSignal` 返回带状态的读取结果。 */
function strength(value: number, unit: '%' | 'dBm' = '%'): SignalReading {
  return { status: 'available', strength: { value, unit } }
}

/** 读不到信号强度，且没有可分类的原因。 */
const noSignal: SignalReading = { status: 'unavailable' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

function fixture(overrides: Partial<Parameters<typeof createNetworkInformation>[0]> = {}, read?: PublicIpSource['read']) {
  let onConnection: ((type: ConnectionType) => void) | undefined
  let snapshot = initialNetworkDetails
  const information = createNetworkInformation({
    readConnection: async () => 'wifi',
    subscribeConnection: (listener) => {
      onConnection = listener
      return () => {
        onConnection = undefined
      }
    },
    readSignal: async () => strength(82),
    readLocalIp: async () => localAddress('192.168.1.23'),
    copyText: async () => {},
    ...overrides,
  })
  if (read) {
    information.configurePublicIpReader({ read })
  }
  return {
    ...information,
    details: () => snapshot,
    openDetails: () => information.subscribeDetails((details: NetworkDetails) => {
      snapshot = details
    }),
    networkChanged: (type: ConnectionType) => onConnection?.(type),
    isListening: () => onConnection !== undefined,
  }
}

function settled() {
  return new Promise<void>(resolve => setImmediate(resolve))
}

test('类型读取未返回时不发公网查询，连接确定后自动查询，失败不影响局域网地址', async () => {
  const connection = deferred<ConnectionType>()
  const publicIp = deferred<string>()
  const localIp = deferred<LocalIpReading>()
  let publicReads = 0
  const session = fixture({
    readConnection: () => connection.promise,
    readLocalIp: () => localIp.promise,
    readSignal: async () => {
      throw new Error('无 Wi-Fi 权限')
    },
  }, () => {
    publicReads++
    return { promise: publicIp.promise, abort() {} }
  })

  session.openDetails()
  await settled()
  localIp.resolve(localAddress('192.168.1.23'))
  await settled()
  assert.deepEqual(session.details().localIp, { status: 'available', value: '192.168.1.23' })
  assert.deepEqual(formatNetworkSummary(session.details().summary), { connection: '读取中', signal: '读取中', publicIp: '读取中', localIp: '192.168.1.23' })
  assert.deepEqual(session.details().publicIp, { status: 'checking' })
  assert.equal(publicReads, 0)

  connection.reject(new Error('获取网络类型失败'))
  await settled()
  assert.equal(publicReads, 1, '连接类型确定后无需点按即自动查询')
  publicIp.reject(new Error('公网查询失败'))
  await settled()
  assert.deepEqual(formatNetworkSummary(session.details().summary), { connection: '未知', signal: '暂不可用', publicIp: '暂不可用', localIp: '192.168.1.23' })
  assert.equal(session.details().localIp.status, 'available')
  assert.deepEqual(session.details().publicIp, { status: 'unavailable' })
  assert.equal(publicReads, 1, '失败后不自动重发，等刷新或切网')
})

test('首页摘要携带两个地址：进入读一次，切页与重进不重读，切网才重读', async () => {
  let localReads = 0
  let publicReads = 0
  const session = fixture({
    readLocalIp: async () => {
      localReads++
      return { status: 'failed', errMsg: 'getLocalIPAddress:fail 模块未就绪' }
    },
  }, () => {
    publicReads++
    return { promise: Promise.resolve('8.8.4.4'), abort() {} }
  })
  let summary: NetworkSummary | undefined
  const closeSummary = session.subscribeSummary((value) => {
    summary = value
  })
  await settled()
  // 首页也展示局域网地址，所以摘要订阅自己就要触发一次读取，没有「只有详情页才读」的路径。
  assert.equal(localReads, 1, '首页进入即读取局域网地址')
  assert.equal(publicReads, 1, '首页进入即读取公网出口')
  assert.equal(session.isListening(), true)
  assert.deepEqual(formatNetworkSummary(summary!), { connection: 'Wi-Fi', signal: '82%', publicIp: '8.8.4.4', localIp: '读取失败' })

  const closeDetails = session.openDetails()
  await settled()
  assert.equal(localReads, 1, '进入详情不重读，复用摘要已取得的数据')
  assert.equal(publicReads, 1, '进入详情不重发公网查询')
  assert.deepEqual(summary, session.details().summary, '首页与详情页读同一份摘要')
  closeDetails()

  const closeAgain = session.openDetails()
  await settled()
  assert.equal(localReads, 1, '离开再进入详情，网络未切换就不重读')
  assert.equal(publicReads, 1)
  assert.equal(session.details().localIp.status, 'failed', '失败结果保持到用户刷新或切网')

  session.refresh()
  await settled()
  assert.equal(localReads, 2, '用户主动刷新才重读')
  assert.equal(publicReads, 2)
  closeAgain()

  // 页面都不在时切网：只作废在途回执，下一次进入页面再读，不丢掉这次切换。
  closeSummary()
  session.networkChanged('5g')
  assert.equal(session.isListening(), true, '连接监听跨页面保留，离开页面期间的切网仍能被察觉')
  assert.equal(localReads, 2)
  const reopen = session.subscribeSummary(() => {})
  await settled()
  assert.equal(localReads, 3, '离开页面期间切过网，重新进入要清空旧地址并重读')
  assert.equal(publicReads, 3)
  reopen()

  const reopened = session.subscribeSummary(() => {})
  await settled()
  assert.equal(localReads, 3, '回到页面不重读')
  reopened()
})

test('没有合格 Hub 来源时摘要公网地址按暂不可用呈现，不查询', async () => {
  const session = fixture({ readLocalIp: async () => localAddress('192.168.1.23') })
  const close = session.openDetails()
  await settled()
  assert.deepEqual(session.details().publicIp, { status: 'disabled' }, '没有合格 Hub 来源时不查询公网出口')
  assert.deepEqual(session.details().summary.publicIp, { status: 'unavailable' })
  assert.equal(formatNetworkSummary(session.details().summary).publicIp, '暂不可用')
  close()
})

test('局域网地址读取失败后不自动重试，用户刷新或切网才重读', async () => {
  let localReads = 0
  const session = fixture({
    readLocalIp: async () => {
      localReads++
      return { status: 'failed', errMsg: 'getLocalIPAddress:fail 系统错误' }
    },
  }, () => ({ promise: Promise.resolve('8.8.4.4'), abort() {} }))
  let summary: NetworkSummary | undefined
  const closeDetails = session.openDetails()
  const closeSummary = session.subscribeSummary((value) => {
    summary = value
  })
  await settled()
  assert.equal(localReads, 1)
  assert.deepEqual(session.details().localIp, { status: 'failed' })
  assert.equal(formatNetworkSummary(summary!).localIp, '读取失败')
  await settled()
  await settled()
  assert.equal(localReads, 1, '失败后不自动重试')
  assert.notEqual(formatNetworkSummary(summary!).localIp, '暂不可用', '失败不能被说成暂不可用')
  session.refresh()
  await settled()
  assert.equal(localReads, 2, '用户主动刷新才重试')
  session.networkChanged('wifi')
  await settled()
  assert.equal(localReads, 3, '切网也要重读')
  closeDetails()
  closeSummary()
})

test('同为 Wi-Fi 的连接事件和连续刷新废弃旧信号及旧地址', async () => {
  const signals = Array.from({ length: 3 }, () => deferred<SignalReading>())
  const publicIps = Array.from({ length: 3 }, () => deferred<string>())
  const localIps = Array.from({ length: 3 }, () => deferred<LocalIpReading>())
  let signalReads = 0
  let publicReads = 0
  let aborts = 0
  let localReads = 0
  const session = fixture({
    readSignal: () => signals[signalReads++]!.promise,
    readLocalIp: () => localIps[localReads++]!.promise,
  }, () => ({ promise: publicIps[publicReads++]!.promise, abort: () => { aborts++ } }))

  session.openDetails()
  await settled()
  assert.equal(publicReads, 1, '进入详情自动查询一次')
  assert.equal(session.details().publicIp.status, 'loading')
  const firstRevision = session.details().revision
  session.networkChanged('wifi')
  assert.ok(session.details().revision > firstRevision)
  assert.deepEqual(formatNetworkSummary(session.details().summary), { connection: 'Wi-Fi', signal: '读取中', publicIp: '读取中', localIp: '读取中' })
  assert.equal(session.details().publicIp.status, 'loading', '切网清除旧地址并自动重新查询')
  assert.equal(publicReads, 2)
  assert.equal(aborts, 1)
  session.refresh()
  assert.equal(aborts, 2)
  await settled()
  assert.equal(publicReads, 3)
  signals[2]!.resolve(strength(53))
  publicIps[2]!.resolve('2606:4700:0020::71')
  localIps[2]!.resolve(localAddress('fd12:3456:789a:1:1234:5678:9abc:def0'))
  await settled()
  const latest = session.details()

  signals[0]!.resolve(strength(91))
  signals[1]!.resolve(strength(21))
  publicIps[0]!.resolve('192.0.2.24')
  publicIps[1]!.reject(new Error('旧的请求失败'))
  localIps[0]!.resolve(localAddress('192.168.10.2'))
  localIps[1]!.resolve(localAddress('192.168.10.3'))
  await settled()
  assert.strictEqual(session.details(), latest)
  assert.deepEqual(formatNetworkSummary(latest.summary), {
    connection: 'Wi-Fi',
    signal: '53%',
    publicIp: '2606:4700:0020::71',
    localIp: 'fd12:3456:789a:1:1234:5678:9abc:def0',
  })
  assert.deepEqual(latest.publicIp, { status: 'available', value: '2606:4700:0020::71' })
})

test('断网立即清空全部旧字段，重连时迟到的类型和地址回调不会覆盖新连接', async () => {
  const firstConnection = deferred<ConnectionType>()
  const firstIp = deferred<string>()
  let publicReads = 0
  const session = fixture({
    readConnection: () => firstConnection.promise,
    readSignal: async type => type === '5g' ? strength(-94, 'dBm') : noSignal,
  }, () => ({ promise: ++publicReads === 1 ? firstIp.promise : Promise.resolve('2001:db8::48'), abort() {} }))
  session.openDetails()
  await settled()
  assert.equal(publicReads, 0, '连接类型未确定前不查询')
  session.networkChanged('wifi')
  assert.equal(publicReads, 1, '连接确定后自动查询')
  assert.equal(session.details().publicIp.status, 'loading')
  session.networkChanged('offline')
  assert.equal(session.details().publicIp.status, 'offline')
  assert.deepEqual(formatNetworkSummary(session.details().summary), { connection: '离线', signal: '暂不可用', publicIp: '暂不可用', localIp: '暂不可用' })
  assert.equal(session.details().localIp.status, 'unavailable')
  session.networkChanged('5g')
  firstConnection.resolve('wifi')
  firstIp.resolve('8.8.4.4')
  await settled()
  assert.equal(publicReads, 2, '重新联网后自动重新查询')
  assert.deepEqual(formatNetworkSummary(session.details().summary), { connection: '5G', signal: '-94 dBm', publicIp: '暂不可用', localIp: '192.168.1.23' })
  assert.deepEqual(session.details().publicIp, { status: 'unavailable' })
  assert.equal(await session.copyAddress('publicIp'), 'unavailable')
})

test('订阅时同步报告离线，初始刷新不发起字段查询', () => {
  let reads = 0
  const unexpectedRead = () => {
    reads++
    return Promise.reject(new Error('离线时无需查询字段'))
  }
  const session = fixture({
    subscribeConnection: (listener) => {
      listener('offline')
      return () => {}
    },
    readConnection: unexpectedRead,
    readLocalIp: unexpectedRead,
    readSignal: unexpectedRead,
  }, () => ({ promise: unexpectedRead(), abort() {} }))
  session.openDetails()
  assert.equal(reads, 0)
  assert.deepEqual(formatNetworkSummary(session.details().summary), { connection: '离线', signal: '暂不可用', publicIp: '暂不可用', localIp: '暂不可用' })
  assert.equal(session.details().localIp.status, 'unavailable')
})

test('公网地址只在读取中、有值与未取得之间变化，没有「测速中暂停」这种状态', async () => {
  const publicIp = deferred<string>()
  const session = fixture({}, () => ({ promise: publicIp.promise, abort() {} }))
  const close = session.openDetails()
  await settled()
  assert.equal(formatPublicIpField(session.details().publicIp), '获取中…')
  // 取消暂停后字段没有测速入口：读取中就是读取中，失败就是暂不可用，两者不混用。
  assert.notEqual(formatPublicIpField({ status: 'loading' }), formatPublicIpField({ status: 'unavailable' }))
  assert.equal(formatPublicIpField({ status: 'unavailable' }), '暂不可用')

  publicIp.resolve('8.8.4.4')
  await settled()
  assert.deepEqual(session.details().publicIp, { status: 'available', value: '8.8.4.4' })
  assert.equal(formatPublicIpField(session.details().publicIp), '8.8.4.4')
  assert.equal(await session.copyAddress('publicIp'), 'copied')
  close()
})

test('可分别复制完整 IPv4 与 IPv6，复制失败可重试且不影响其他字段', async () => {
  const longIp = 'FD12:3456:789a:1:1234:5678:9abc:def0'
  const copied: string[] = []
  const session = fixture({
    readLocalIp: async () => localAddress(longIp),
    copyText: async (address) => {
      copied.push(address)
      if (copied.length === 1) {
        throw new Error('拒绝写入剪贴板')
      }
    },
  }, () => ({ promise: Promise.resolve('8.8.4.4'), abort() {} }))
  session.openDetails()
  assert.equal(await session.copyAddress('localIp'), 'unavailable')
  await settled()
  assert.equal(await session.copyAddress('localIp'), 'failed')
  assert.equal(await session.copyAddress('publicIp'), 'copied')
  assert.equal(await session.copyAddress('localIp'), 'copied')
  assert.deepEqual(copied, [longIp, '8.8.4.4', longIp])
})

test('连接变化和离开详情后，迟到的复制回调不显示成功', async () => {
  const pending = deferred<void>()
  const session = fixture({ copyText: () => pending.promise })
  const close = session.openDetails()
  await settled()
  const copying = session.copyAddress('localIp')
  const previous = session.details()
  session.networkChanged('offline')
  close()
  pending.resolve()
  assert.equal(await copying, 'stale')
  assert.notEqual(session.details(), previous)
})

test('地址校验接受完整 IPv4、压缩和未压缩 IPv6、IPv4 嵌入 IPv6', () => {
  for (const valid of [
    '192.0.2.24',
    'FD12:3456:789a:1:1234:5678:9abc:def0',
    '2001:0DB8::71',
    '::ffff:192.0.2.24',
    '::1',
  ]) {
    assert.equal(readIpAddress(valid), valid)
  }
  for (const invalid of [
    null,
    0,
    '',
    '0.0.0.0',
    '::',
    '0:0:0:0:0:0:0:0',
    '192.0.2.256',
    '192.0.2.01',
    '192.0.2.1:8080',
    '2001:db8::1::2',
    '2001:db8:0:1',
    '[2001:db8::1]',
    '2001:db8:1:2:3:4:5::192.0.2.24',
  ]) {
    assert.equal(readIpAddress(invalid), null)
  }
})

test('局域网地址的「设备不支持」与「读取失败」给不同结论，不与「暂不可用」共用', async () => {
  const unsupported = fixture({ readLocalIp: async () => ({ status: 'unsupported' }) })
  unsupported.openDetails()
  await settled()
  assert.deepEqual(unsupported.details().localIp, { status: 'unsupported' })
  assert.equal(formatLocalIpField(unsupported.details().localIp), '设备不支持')

  const failed = fixture({ readLocalIp: async () => ({ status: 'failed', errMsg: 'getLocalIPAddress:fail 系统错误' }) })
  failed.openDetails()
  await settled()
  assert.deepEqual(failed.details().localIp, { status: 'failed' })
  assert.equal(formatLocalIpField(failed.details().localIp), '读取失败')

  const empty = fixture({ readLocalIp: async () => ({ status: 'empty' }) })
  empty.openDetails()
  await settled()
  assert.deepEqual(empty.details().localIp, { status: 'unavailable' })
  assert.equal(formatLocalIpField(empty.details().localIp), '暂不可用')

  const broken = fixture({
    readLocalIp: async () => {
      throw new Error('适配层中断')
    },
  })
  broken.openDetails()
  await settled()
  assert.deepEqual(broken.details().localIp, { status: 'failed' })

  const conclusions = [unsupported, failed, empty].map(session => formatLocalIpField(session.details().localIp))
  assert.equal(new Set(conclusions).size, 3, '三种原因给出三个不同结论')

  const placeholder = fixture({ readLocalIp: async () => ({ status: 'available', address: '0.0.0.0' }) })
  placeholder.openDetails()
  await settled()
  assert.deepEqual(placeholder.details().localIp, { status: 'unavailable' }, '占位地址仍按未读到处理')

  const loading = fixture()
  assert.equal(formatLocalIpField(initialNetworkDetails.localIp), '读取中')
  assert.equal(formatLocalIpField({ status: 'available', value: '192.168.1.4' }), '192.168.1.4')
  assert.equal(loading.details().localIp.status, 'loading')
})

test('信号读不到时按原因分类给可执行提示，不与「暂不可用」共用一句', async () => {
  const reasons = ['permission-denied', 'location-off', 'wifi-off', 'incomplete'] as const
  const conclusions: string[] = []
  for (const reason of reasons) {
    const session = fixture({ readSignal: async () => ({ status: 'unavailable', reason }) })
    session.openDetails()
    await settled()
    assert.deepEqual(session.details().summary.signal, { status: 'unavailable' })
    assert.equal(session.details().summary.signalReason, reason)
    const text = formatNetworkSummary(session.details().summary).signal
    assert.notEqual(text, '暂不可用', `${reason} 不能塌成笼统结论`)
    assert.ok(formatSignalFailureHint(reason), `${reason} 必须给出可执行的下一步`)
    conclusions.push(text)
  }
  assert.equal(new Set(conclusions).size, reasons.length, '四种原因给出四个不同结论')

  // 没有原因分类时仍按原来的「暂不可用」呈现，不编造提示。
  const unknown = fixture({ readSignal: async () => noSignal })
  unknown.openDetails()
  await settled()
  assert.equal(formatNetworkSummary(unknown.details().summary).signal, '暂不可用')
  assert.equal(formatSignalFailureHint(undefined), undefined)

  // 读到值时不带原因，避免旧原因挂在新读数上。
  const available = fixture({ readSignal: async () => strength(82) })
  available.openDetails()
  await settled()
  assert.equal(formatNetworkSummary(available.details().summary).signal, '82%')
  assert.equal(available.details().summary.signalReason, undefined)
})

test('「系统未提供」说明 Wi-Fi 已连接但系统不给强度，与其它三个分类各给一个结论', async () => {
  const session = fixture({ readSignal: async () => ({ status: 'unavailable', reason: 'incomplete' }) })
  session.openDetails()
  await settled()
  const summary = session.details().summary
  // `incomplete` 的两个来源（`errCode: 12010` 与成功回执没有可用强度）对用户是同一件事：
  // Wi-Fi 连着，系统不给强度。说成「读取失败」会让用户去修一个没坏的网络。
  assert.equal(formatNetworkSummary(summary).signal, '系统未提供')
  const hint = formatSignalFailureHint(summary.signalReason)
  assert.match(hint ?? '', /Wi-Fi 已连接/)
  assert.match(hint ?? '', /刷新/, '先给可自己重试的一步')
  assert.match(hint ?? '', /精确位置/, '再给 Android 上可执行的权限一步')

  const labels = (['permission-denied', 'location-off', 'wifi-off'] as const)
    .map(reason => formatNetworkSummary({ ...summary, signalReason: reason }).signal)
  assert.deepEqual(labels, ['未授权', '定位未开', 'Wi-Fi 未开'])
})
