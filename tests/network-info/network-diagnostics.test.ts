import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

type Diagnostics = typeof import('../../src/platform/wechat/network-diagnostics.ts')

const ENTRY = fileURLToPath(new URL('../../src/platform/wechat/network-diagnostics.ts', import.meta.url))

/**
 * 诊断开关是构建期静态判定：显式 `=1` / `=0` 覆盖默认值，未设置时跟随构建类型
 * （`import.meta.env.DEV`）。纯 Node 加载源码时没有 `import.meta.env`，恒为关。
 * 因此这里按构建期取值编译同一份源码再加载产物，验证的是真机真实运行的那份代码，
 * 而不是源码里的分支。`envFile: false` 保证本机 `.env.local` 不会改变结果。
 *
 * `import.meta.env.DEV` 由 Vite 按 `NODE_ENV` 注入（`DEV = NODE_ENV !== 'production'`），
 * 而 weapp-vite 的 `wv dev` 正是把 `NODE_ENV` 设为 `development`、`wv build` 设为 `production`。
 * 因此这里用 `NODE_ENV` 复现两种构建，而不是只改 `mode`：`vite build` 无论 mode 如何都会
 * 把 NODE_ENV 当正式构建，只改 mode 得到的是同一种产物。
 */
async function compiled(t: TestContext, options: { readonly command?: 'dev' | 'build', readonly switchValue?: string } = {}) {
  const { command = 'build', switchValue } = options
  const code = await withoutPrecisionEnv(async () => {
    const previous = process.env.NODE_ENV
    process.env.NODE_ENV = command === 'dev' ? 'development' : 'production'
    try {
      const output = await build({
        configFile: false,
        envFile: false,
        logLevel: 'silent',
        mode: command === 'dev' ? 'development' : 'production',
        // 不设置开关时连 `define` 都不给：验证的是「零配置」这条默认路径。
        ...(switchValue === undefined
          ? {}
          : { define: { 'import.meta.env.VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS': JSON.stringify(switchValue) } }),
        build: { write: false, lib: { entry: ENTRY, formats: ['es'] } },
      })
      assert.ok(Array.isArray(output))
      const chunk = output[0].output[0]
      assert.equal(chunk.type, 'chunk')
      return chunk.code
    }
    finally {
      if (previous === undefined) {
        delete process.env.NODE_ENV
      }
      else {
        process.env.NODE_ENV = previous
      }
    }
  })
  const entry = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${encodeURIComponent(t.name)}`
  const module: Diagnostics = await import(entry)
  const error = t.mock.method(console, 'error', () => {})
  return { ...module, error, code }
}

test('显式 1 时失败回执带错误码输出，缺失错误码时退回不带码的格式', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure, error } = await compiled(t, { switchValue: '1' })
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

test('显式 1 时空值与能力缺失的输出格式保持不变', async (t) => {
  const { reportHostFailure, error } = await compiled(t, { switchValue: '1' })

  reportHostFailure('getConnectedWifi', { status: 'empty' })
  reportHostFailure('getConnectedWifi', { status: 'unsupported' })
  reportHostFailure('setClipboardData', { status: 'failed', errMsg: 'setClipboardData:fail 系统限制', errCode: 100 })
  assert.deepEqual(error.mock.calls.map(call => call.arguments[0]), [
    '[network] getConnectedWifi empty',
    '[network] getConnectedWifi unsupported',
    '[network] setClipboardData failed errCode=100: setClipboardData:fail 系统限制',
  ])
})

test('开发构建零配置即输出：不需要额外设置构建期开关', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure, error } = await compiled(t, { command: 'dev' })
  assert.equal(networkDiagnosticsEnabled, true)

  reportHostFailure('getConnectedWifi', { status: 'failed', errMsg: 'getConnectedWifi:fail gps not turned on', errCode: 12006 })
  assert.deepEqual(error.mock.calls.at(-1)?.arguments, ['[network] getConnectedWifi failed errCode=12006: getConnectedWifi:fail gps not turned on'])
})

test('正式构建零配置时不输出，且产物里不含诊断字符串', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure, error, code } = await compiled(t, { command: 'build' })
  assert.equal(networkDiagnosticsEnabled, false)
  reportHostFailure('getConnectedWifi', { status: 'failed', errMsg: 'getConnectedWifi:fail', errCode: 12010 })
  reportHostFailure('startWifi', { status: 'unsupported' })
  assert.equal(error.mock.callCount(), 0, '正式包不得在用户设备上留调试输出')
  assert.equal(code.includes('[network]'), false, '关闭时诊断字符串应被整体摇掉')
})

test('显式 0 在开发构建里也能关掉，显式 1 在正式构建里也能打开', async (t) => {
  const devOff = await compiled(t, { command: 'dev', switchValue: '0' })
  assert.equal(devOff.networkDiagnosticsEnabled, false)
  devOff.reportHostFailure('startWifi', { status: 'unsupported' })
  assert.equal(devOff.error.mock.callCount(), 0)
  assert.equal(devOff.code.includes('[network]'), false, '显式关闭时同样整段摇掉')

  const prodOn = await compiled(t, { command: 'build', switchValue: '1' })
  assert.equal(prodOn.networkDiagnosticsEnabled, true)
  prodOn.reportHostFailure('getSetting', { status: 'failed', errMsg: 'getSetting:fail' })
  assert.deepEqual(prodOn.error.mock.calls.at(-1)?.arguments, ['[network] getSetting failed: getSetting:fail'])
})

test('纯 Node 加载源码时没有 import.meta.env，开关按关闭处理', async (t) => {
  const { networkDiagnosticsEnabled, reportHostFailure }: Diagnostics
    = await import('../../src/platform/wechat/network-diagnostics.ts')
  const error = t.mock.method(console, 'error', () => {})
  assert.equal(networkDiagnosticsEnabled, false)
  reportHostFailure('getConnectedWifi', { status: 'failed', errMsg: 'getConnectedWifi:fail' })
  assert.equal(error.mock.callCount(), 0)
})
