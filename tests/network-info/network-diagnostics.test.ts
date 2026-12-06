import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

type Diagnostics = typeof import('../../src/platform/wechat/network-diagnostics.ts')

const ENTRY = fileURLToPath(new URL('../../src/platform/wechat/network-diagnostics.ts', import.meta.url))

/**
 * 诊断开关是 `import.meta.env.X === '1'` 的构建期静态比较，纯 Node 加载源码时恒为关。
 * 因此这里按构建期取值编译同一份源码再加载产物，验证的是正式包真实运行的那份代码，
 * 而不是源码里的分支。`envFile: false` + 显式 `define` 保证本机 `.env.local` 不会改变结果。
 */
async function compiled(t: TestContext, switchValue: string) {
  const code = await withoutPrecisionEnv(async () => {
    const output = await build({
      configFile: false,
      envFile: false,
      logLevel: 'silent',
      define: { 'import.meta.env.VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS': JSON.stringify(switchValue) },
      build: { write: false, lib: { entry: ENTRY, formats: ['es'] } },
    })
    assert.ok(Array.isArray(output))
    const chunk = output[0].output[0]
    assert.equal(chunk.type, 'chunk')
    return chunk.code
  })
  const entry = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${encodeURIComponent(t.name)}`
  const module: Diagnostics = await import(entry)
  const error = t.mock.method(console, 'error', () => {})
  return { ...module, error, code }
}

test('开关为 1 时失败回执带错误码输出，缺失错误码时退回不带码的格式', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure, error } = await compiled(t, '1')
  assert.equal(networkDiagnosticsEnabled, true)

  reportHostFailure('getConnectedWifi', { status: 'failed', errMsg: 'getConnectedWifi:fail', errCode: 12010 })
  assert.deepEqual(error.mock.calls.at(-1)?.arguments, ['[network] getConnectedWifi failed errCode=12010: getConnectedWifi:fail'])

  reportHostFailure('getLocalIPAddress', { status: 'failed', errMsg: 'getLocalIPAddress:fail 系统错误' })
  assert.deepEqual(error.mock.calls.at(-1)?.arguments, ['[network] getLocalIPAddress failed: getLocalIPAddress:fail 系统错误'])

  // 宿主只回错误码、没有文案时不留悬空冒号；这是真机上可能出现的形状。
  reportHostFailure('startWifi', { status: 'failed', errMsg: '', errCode: 12000 })
  assert.deepEqual(error.mock.calls.at(-1)?.arguments, ['[network] startWifi failed errCode=12000'])

  reportHostFailure('startWifi', { status: 'failed', errMsg: '' })
  assert.deepEqual(error.mock.calls.at(-1)?.arguments, ['[network] startWifi failed'])

  assert.equal(error.mock.callCount(), 4, '每条非成功回执输出一行')
})

test('开关为 1 时空值与能力缺失的输出格式保持不变', async (t) => {
  const { reportHostFailure, error } = await compiled(t, '1')

  reportHostFailure('getConnectedWifi', { status: 'empty' })
  reportHostFailure('getConnectedWifi', { status: 'unsupported' })
  reportHostFailure('setClipboardData', { status: 'failed', errMsg: 'setClipboardData:fail 系统限制', errCode: 100 })
  assert.deepEqual(error.mock.calls.map(call => call.arguments[0]), [
    '[network] getConnectedWifi empty',
    '[network] getConnectedWifi unsupported',
    '[network] setClipboardData failed errCode=100: setClipboardData:fail 系统限制',
  ])
})

test('开关不为 1 时零输出，且产物里不含诊断字符串', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure, error, code } = await compiled(t, '')
  assert.equal(networkDiagnosticsEnabled, false)
  reportHostFailure('getConnectedWifi', { status: 'failed', errMsg: 'getConnectedWifi:fail', errCode: 12010 })
  reportHostFailure('startWifi', { status: 'unsupported' })
  assert.equal(error.mock.callCount(), 0, '正式包不得在用户设备上留调试输出')
  assert.equal(code.includes('[network]'), false, '关闭时诊断字符串应被整体摇掉')
})

test('纯 Node 加载源码时没有 import.meta.env，开关按关闭处理', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure }: Diagnostics
    = await import('../../src/platform/wechat/network-diagnostics.ts')
  const error = t.mock.method(console, 'error', () => {})
  assert.equal(networkDiagnosticsEnabled, false)
  reportHostFailure('getConnectedWifi', { status: 'failed', errMsg: 'getConnectedWifi:fail' })
  assert.equal(error.mock.callCount(), 0)
})
