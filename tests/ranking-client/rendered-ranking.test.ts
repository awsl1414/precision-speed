/* eslint-disable test/no-import-node-test -- 与本目录共用 Node 的离线测试入口。 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

test('Web 实际编译排行页可刷新、去测速和历史，固定装配不查询登录、旧云或未准入端口', async (t) => {
  const browser = process.env.PS_RANKING_CHROME
  assert.ok(browser, 'PS_RANKING_CHROME 必须指向已安装的 Chrome 可执行文件')
  const directory = await mkdtemp(join(tmpdir(), 'ps-ranking-web-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const dist = resolve(process.env.PS_RANKING_WEB_DIST ?? 'dist/web')
  const [index, compiled] = await Promise.all([readFile(join(dist, 'index.html'), 'utf8'), readFile(join(dist, 'index.js'), 'utf8')])
  assert.ok(compiled.includes('hub.example.invalid') && compiled.includes('ps-cloud-fixture'), '须使用指定的合成 Hub 和旧云配置编译')
  const entry = join(directory, 'index.html')
  await writeFile(entry, index.replace(/<script type="module"[^>]+><\/script>/, () => `
    <base href="${pathToFileURL(`${dist}/`).href}">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src file: data:; connect-src 'none'">
    <script>
      const calls = []
      const failures = []
      const deny = name => (..._args) => { calls.push(name); throw Error(name) }
      let atLegacyHistory = false
      const parse = JSON.parse
      JSON.parse = (text, ...args) => {
        if (!atLegacyHistory && String(text).includes('legacy-ranking-catalog-sentinel')) deny('legacy ranking catalog')()
        return parse(text, ...args)
      }
      const guardWx = host => {
        const cloud = { init: deny('cloud.init'), callFunction: deny('cloud.callFunction') }
        Object.defineProperty(host, 'cloud', { configurable: true, get: () => atLegacyHistory ? cloud : deny('wx.cloud')() })
        return Object.assign(host, { request: deny('wx.request'), login: deny('wx.login'), checkSession: deny('wx.checkSession'), connectSocket: deny('wx.connectSocket') })
      }
      let guardedWx
      Object.defineProperty(window, 'wx', {
        configurable: true,
        get: () => guardedWx,
        set: host => {
          guardedWx = guardWx(host)
          const get = host.getStorageSync.bind(host)
          host.getStorageSync = key => {
            if (!atLegacyHistory && /^precision-speed:(identity|ranking-publication):/.test(key)) deny(key)()
            return get(key)
          }
        },
      })
      window.fetch = deny('fetch')
      window.XMLHttpRequest = deny('xhr')
      window.WebSocket = deny('socket')
      navigator.sendBeacon = deny('beacon')
      window.addEventListener('error', event => failures.push(event.message || 'error'))
      window.addEventListener('unhandledrejection', event => failures.push(String(event.reason)))
      const launch = async () => {
        const root = document.documentElement
        let phase = 'launch'
        const waitFor = async (read) => {
          for (let i = 0; i < 100; i++) {
            const value = read()
            if (value) return value
            await new Promise(resolve => setTimeout(resolve, 10))
          }
          throw Error(phase + ': ' + renderedText(document.body).replace(/\\s+/g, ' ').slice(-600))
        }
        const findAll = (selector, root = document) => [
          ...root.querySelectorAll(selector),
          ...[...root.querySelectorAll('*')].flatMap(el => el.shadowRoot ? findAll(selector, el.shadowRoot) : []),
        ]
        const renderedText = el => el.matches?.('script,style') ? '' : el.nodeType === 3 ? el.textContent : [...el.childNodes, ...(el.shadowRoot?.childNodes ?? [])].map(renderedText).join(' ')
        const tap = async selector => {
          const button = await waitFor(() => findAll(selector).find(el => el.getClientRects().length))
          button.click()
        }
        try {
          await waitFor(() => window.wx && window.getCurrentPages?.().length)
          guardWx(wx)
          const route = () => getCurrentPages().at(-1)?.route
          let historyReads = 0
          const get = wx.getStorageSync.bind(wx)
          const record = { id: 'fixture-legacy', channelId: 'fixture-site-a', completedAt: Date.now() - 1000, networkType: 'wifi', latencyMs: 28, downloadMbps: 10, uploadMbps: 4, nodeId: 'fixture-site-a', methodId: 'fixture-method-a' }
          wx.setStorageSync('precision-speed:speed-history:v1', [record])
          wx.getStorageSync = key => { if (key === 'precision-speed:speed-history:v1') historyReads++; return get(key) }
          phase = 'ranking render'
          await wx.switchTab({ url: '/pages/ranking/index' })
          await waitFor(() => findAll('.ranking-page')[0])
          phase = 'ranking copy'
          const text = () => renderedText(document.body).replace(/\\s+/g, ' ')
          await waitFor(() => text().includes('公开榜单暂不可用') && text().includes('下载 10 Mbps'))
          if (!text().includes('无法确认这条成绩的比较口径')) throw Error('本机旧记录不能发送')
          if (findAll('.ranking-comparison__request,.ranking-comparison__send').length) throw Error('未准入的比较出现发送入口')
          if (/撤回公开|暂无公开成绩/.test(text())) throw Error('不可用不是空榜，不能从匿名列表撤回')
          phase = 'refresh'
          const before = historyReads
          await tap('.ranking-page .ranking-refresh')
          await waitFor(() => historyReads > before)
          phase = 'retry'
          const after = historyReads
          await tap('.ranking-page .ranking-retry')
          await waitFor(() => historyReads > after)
          phase = 'measure'
          await tap('.ranking-measure')
          await waitFor(() => route() === 'pages/index/index')
          await wx.switchTab({ url: '/pages/ranking/index' })
          phase = 'history'
          const navigate = wx.navigateTo.bind(wx)
          wx.navigateTo = options => {
            if (options.url === '/pages/history/index') atLegacyHistory = true
            return navigate(options)
          }
          await tap('.ranking-page .ranking-history')
          await waitFor(() => route() === 'pages/history/index')
          if (calls.length || failures.length) throw Error(JSON.stringify({ calls, failures }))
          root.dataset.rankingEvidence = 'passed'
        } catch (error) {
          root.dataset.rankingEvidence = [String(error), ...calls, ...failures].join('; ')
        }
      }
      window.addEventListener('load', launch)
    </script>
    <script type="module">${compiled.replace(/<\/script/gi, '<\\/script')}</script>`))
  const { stdout } = await run(browser, [
    '--headless',
    '--disable-background-networking',
    '--disable-gpu',
    '--disable-crash-reporter',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--disable-default-apps',
    '--no-first-run',
    '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    `--user-data-dir=${join(directory, 'profile')}`,
    '--virtual-time-budget=4000',
    '--dump-dom',
    pathToFileURL(entry).href,
  ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }).catch((error: { stdout?: string, stderr?: string, message: string }) => {
    if (error.stderr?.includes('Teardown watchdog expired') && error.stdout?.includes('data-ranking-evidence=')) {
      return { stdout: error.stdout }
    }
    assert.fail(error.stdout?.match(/data-ranking-evidence="([^"]*)"/)?.[1] ?? error.message)
  })
  assert.equal(stdout.match(/data-ranking-evidence="([^"]*)"/)?.[1], 'passed')
})
