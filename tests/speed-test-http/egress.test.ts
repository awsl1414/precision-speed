import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目用 Node 自带运行器执行固定样本，无需增加测试依赖。
import { test } from 'node:test'
import { createUapiEgressAdapter } from '../../src/platform/speed-test/index.ts'
import { createPublicIpLookup } from '../../src/platform/speed-test/public-ip-lookup.ts'
import { CONTEXT, harness, KIB, PUBLIC_IP_ORIGIN, publicIpLookupConfig, responseHeaders, textBytes } from './fixture.ts'

const UNKNOWN = { province: null, carrier: null }
const CONFIG = {
  enabled: true,
  approval: 'fixture-approval',
  disclosure: 'fixture-disclosure',
  requestOrigins: ['https://uapis.cn'],
}
const VALID = {
  ip: '117.182.103.101',
  region: 'China Guangxi Nanning',
  isp: 'China Mobile Communications Group Co., Ltd.',
  asn: 'AS9808',
}

function setup() {
  const host = harness()
  const adapter = createUapiEgressAdapter(host.deps, CONFIG)
  function respond(value: unknown) {
    const call = host.calls[host.calls.length - 1]
    const data = textBytes(JSON.stringify(value))
    const header = responseHeaders(data.byteLength, 'application/json; charset=utf-8')
    call.headers(header, 200)
    call.success(data, header)
  }
  return { ...host, ...adapter, respond }
}

test('出口自查仅在配置启用且记录许可和告知时调用', async () => {
  const host = harness()
  const disabled = [
    undefined,
    { ...CONFIG, disclosure: '' },
    { ...CONFIG, approval: '' },
    { ...CONFIG, requestOrigins: ['https://uapis.cn:443'] },
    { ...CONFIG, requestOrigins: ['https://elsewhere.example'] },
  ]
  for (const config of disabled) {
    const adapter = createUapiEgressAdapter(host.deps, config)
    assert.deepEqual(await adapter.lookupEgress(CONTEXT).promise, UNKNOWN)
    assert.equal(await adapter.lookupPublicIp(CONTEXT).promise, null)
  }
  assert.deepEqual(host.calls, [])
})

test('UAPI 自查使用固定标准入口，选点结果只包含省份和运营商', async () => {
  const host = setup()
  const hint = host.lookupEgress({ ...CONTEXT, timeoutMs: 3_000 })
  const [call] = host.calls
  assert.equal(call.options.url, 'https://uapis.cn/api/v1/network/myip')
  assert.equal(call.options.method, 'GET')
  assert.equal(call.options.data, undefined)
  assert.equal(call.options.timeout, 1_200)
  assert.ok(!('authorization' in call.options.header))
  host.respond({ ...VALID, llc: 'China Mobile', beginip: '117.182.64.0' })
  assert.deepEqual(await hint.promise, { province: '45', carrier: 'mobile' })

  const detail = host.lookupPublicIp(CONTEXT)
  host.respond({ ...VALID, region: 'United States California' })
  assert.equal(await detail.promise, VALID.ip)
})

test('地区按明确别名归一化，缺失独立保留，运营商证据冲突时仅降级运营商', async () => {
  const host = setup()
  const samples = [
    { fields: { region: '中国 内蒙古自治区 呼和浩特市' }, hint: { province: '15', carrier: null } },
    { fields: { region: 'China Inner Mongolia Hohhot' }, hint: { province: '15', carrier: null } },
    { fields: { region: '中国 内蒙古自治区外' }, hint: UNKNOWN },
    { fields: { region: '中国 未知省份', isp: '中国移动' }, hint: { province: null, carrier: 'mobile' } },
    { fields: { region: 'United States Jiangsu', isp: '中国移动' }, hint: UNKNOWN },
    { fields: { region: 'China Hong Kong', isp: '中国移动' }, hint: UNKNOWN },
    { fields: { region: '中国香港', isp: '中国移动' }, hint: UNKNOWN },
    { fields: { region: '中国 江苏省 苏州市', isp: '未知运营商' }, hint: { province: '32', carrier: null } },
    { fields: { region: '中国 江苏省 苏州市', asn: 'AS4538' }, hint: { province: '32', carrier: 'cernet' } },
    { fields: { region: '中国 江苏省 苏州市', asn: 'AS4538', isp: '中国联通' }, hint: { province: '32', carrier: null } },
    { fields: { region: '中国 重庆市', isp: '重庆有线' }, hint: { province: '50', carrier: 'cbn-fixed' } },
    { fields: { region: '中国 海南省 海口市', isp: '广电5G' }, hint: { province: '46', carrier: 'cbn-mobile' } },
    { fields: { region: '中国 海南省 海口市', isp: '中国广电' }, hint: { province: '46', carrier: null } },
    { fields: { isp: '中国电信' }, hint: { province: null, carrier: 'telecom' } },
    { fields: { isp: '中国电信转售', asn: 'AS4837' }, hint: { province: null, carrier: 'unicom' } },
    { fields: { region: '中国电信未知', isp: '中国电信' }, hint: UNKNOWN },
    { fields: { ...VALID, is_proxy: true }, hint: UNKNOWN },
    { fields: { ...VALID, llc: '中国移动（机房）' }, hint: UNKNOWN },
    { fields: { ...VALID, asn: 'AS45090' }, hint: UNKNOWN },
  ]
  for (const { fields, hint } of samples) {
    const result = host.lookupEgress(CONTEXT)
    host.respond({ ip: VALID.ip, ...fields })
    assert.deepEqual(await result.promise, hint, JSON.stringify(fields))
  }
})

test('出口地址接受严格公网 IPv4 和 IPv6，拒绝私网、专用段及畸形写法', async () => {
  const host = setup()
  const publicAddresses = [
    VALID.ip,
    '2409:8A00::1',
    '2409:8a00:0000:0000:0000:0000:0000:0001',
    '2409:8a00::117.182.103.101',
  ]
  for (const ip of publicAddresses) {
    const detail = host.lookupPublicIp(CONTEXT)
    host.respond({ ...VALID, ip })
    assert.equal(await detail.promise, ip)
  }
  const invalid = [
    '',
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '192.168.0.1',
    '100.64.0.1',
    '169.254.1.2',
    '192.0.0.9',
    '192.0.2.6',
    '198.18.0.1',
    '198.51.100.7',
    '203.0.113.8',
    '224.8.1.1',
    '255.255.255.255',
    '8.8.8.8:53',
    '008.8.8.8',
    '8.8.8.256',
    '8.8.8',
    '8.8.8.8 ',
    '8.8\n.8.8',
    '::',
    '::1',
    '::ffff:8.8.8.8',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::12',
    '2001:10::1',
    '2002::1',
    '3fff:fff::1',
    '[2409::1]',
    '2409::1%en0',
    '2409:::1',
    '2409::1::2',
    '2409:ffff:aaaa:bbbb:cccc:dddd::eeee:ffff',
    '2409:8a00:0:0:0:0:1',
    '2409:8a00::12345',
    '2409:8a00::1.2.3.004',
  ]
  for (const ip of invalid) {
    const result = host.lookupEgress(CONTEXT)
    host.respond({ ...VALID, ip })
    assert.deepEqual(await result.promise, UNKNOWN, ip)
  }
})

test('出口额度、字节、时限和取消失败得到可预测结果', async () => {
  const host = setup()
  const policy = responseHeaders(4 * KIB + 1, 'application/json')
  const oversized = host.lookupEgress(CONTEXT)
  host.calls[0].headers(policy)
  assert.equal(host.calls[0].aborts, 1)
  host.calls[0].success(textBytes('{}'), responseHeaders(2, 'application/json'))
  assert.deepEqual(await oversized.promise, UNKNOWN)

  const tlsFailure = host.lookupEgress(CONTEXT)
  host.calls[1].options.fail({ errMsg: 'request:fail tls' })
  host.calls[1].options.complete()
  assert.deepEqual(await tlsFailure.promise, UNKNOWN)

  const httpLimited = host.lookupEgress(CONTEXT)
  host.calls[2].success(textBytes('{}'), responseHeaders(2, 'application/json'), 429)
  assert.deepEqual(await httpLimited.promise, UNKNOWN)

  const malformed = host.lookupEgress(CONTEXT)
  host.calls[3].success(Uint8Array.of(0x7B, 0x80, 0x7D).buffer, responseHeaders(3, 'application/json'))
  assert.deepEqual(await malformed.promise, UNKNOWN)

  const expired = host.lookupEgress({ ...CONTEXT, timeoutMs: 2_000 })
  host.advance(1_200)
  assert.equal(host.calls[4].aborts, 1)
  assert.deepEqual(await expired.promise, UNKNOWN)

  const aborted = host.lookupEgress(CONTEXT)
  aborted.abort()
  aborted.abort()
  host.respond(VALID)
  await assert.rejects(aborted.promise, { kind: 'aborted' })
  assert.equal(host.calls[5].aborts, 1)
  assert.equal(host.pendingTimers(), 0)
  assert.equal(host.calls.length, 6)
})

test('详情自查的发布输入要求明确授权、供应商、域名及双端记录和单一安全地址', () => {
  const host = harness()
  const config = publicIpLookupConfig()
  for (const invalid of [
    undefined,
    '',
    CONFIG,
    { ...config, enabled: 'true' },
    { ...config, version: 2 },
    { ...config, provider: '自查替身\n重定向' },
    { ...config, approval: '' },
    { ...config, disclosure: 'https://example.com' },
    { ...config, domainRegistration: undefined },
    { ...config, verification: { ios: 'fixture-ios' } },
    ...[
      'http://self-check.example.com',
      'https://127.0.0.1',
      'https://host.local',
      'https://self-check.example.com:8443',
      'https://self-check.example.com@elsewhere.example.com',
      'https://self-check.example.com/#',
    ].map(origin => ({ ...config, requestOrigins: [origin] })),
    { ...config, requestOrigins: [PUBLIC_IP_ORIGIN, 'https://other.example.com'] },
    ...['//elsewhere.example.com/ip', '/ip/../lookup', '/%2e%2e/ip', '/ip?key=fixture', '/ip#fragment'].map(path => ({ ...config, path })),
  ]) {
    assert.equal(createPublicIpLookup(host.deps, invalid), undefined)
  }
  assert.equal(createPublicIpLookup(host.deps, config)?.provider, config.provider)
  assert.deepEqual(host.calls, [])
})

test('详情自查 GET 无识别参数，校验公网回执且按时限、响应容量和跳转中止', async () => {
  const host = harness()
  const source = createPublicIpLookup(host.deps, publicIpLookupConfig())!
  const first = source.read()
  const { options } = host.calls[0]
  assert.equal(options.url, `${PUBLIC_IP_ORIGIN}/self-check/my-ip`)
  assert.equal(options.method, 'GET')
  assert.equal(options.data, undefined)
  assert.equal(options.enableCache, false)
  assert.equal(options.redirect, 'manual')
  assert.equal(options.timeout, 1_200)
  assert.deepEqual(Object.keys(options.header).sort(), ['accept', 'accept-encoding', 'cache-control', 'pragma'])
  const privateIp = textBytes('{"ip":"100.64.0.1"}')
  host.calls[0].success(privateIp, responseHeaders(privateIp.byteLength, 'application/json'))
  assert.equal(await first.promise, null)

  const oversized = source.read()
  host.calls[1].headers(responseHeaders(4 * KIB + 1, 'application/json'))
  await assert.rejects(oversized.promise, { kind: 'protocol' })
  assert.equal(host.calls[1].aborts, 1)

  const redirected = source.read()
  host.calls[2].headers({ location: 'https://other.example.com' }, 302)
  await assert.rejects(redirected.promise, { kind: 'http' })
  assert.equal(host.calls[2].aborts, 1)

  const expired = source.read()
  host.advance(1_200)
  await assert.rejects(expired.promise, { kind: 'timeout' })
  assert.equal(host.calls[3].aborts, 1)
  assert.equal(host.calls.length, 4)
  assert.equal(host.pendingTimers(), 0)
})
