import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { Agent, createServer as createHttpServer, request } from 'node:http'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { it } from 'node:test' // eslint-disable-line test/no-import-node-test -- 用 Node 自带测试运行器验收真实进程，无需装 Vitest。
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { createControlServer, nonce } from '../../scripts/figma-mcp-control.mjs'

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('./upstream.mjs', import.meta.url))
const realUpstream = fileURLToPath(new URL('../../scripts/figma-mcp-upstream.mjs', import.meta.url))

function bind(server, port = 0, host = '127.0.0.1') {
  return new Promise((resolve, reject) => server.once('error', reject).listen(port, host, () => resolve(server)))
}

function close(server) {
  server.closeAllConnections?.()
  return new Promise(resolve => server.close(resolve))
}

async function setup(t, opts) {
  const stateDir = await mkdtemp(join(tmpdir(), 'precision-figma-'))
  const reserved = await Promise.all([bind(createServer(), 0, 'localhost'), bind(createServer()), bind(createServer())])
  const [bridgePort, httpPort, controlPort] = reserved.map(server => server.address().port)
  await Promise.all(reserved.map(close))
  const config = { stateDir, bridgePort, httpPort, controlPort, childEntry: fixture, interval: 25, ...opts }
  const env = { ...process.env, HOME: stateDir, USERPROFILE: stateDir, TMPDIR: stateDir, TEMP: stateDir, TMP: stateDir, FIGMA_TEST_CONFIG: JSON.stringify(config), FIGMA_MCP_HTTP_TOKEN: 'unrelated-private-http-token' }
  const jobs = []
  function spawnJob(command) {
    const ps = spawn(process.execPath, [cli, command], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const stream of [ps.stdout, ps.stderr]) {
      stream.setEncoding('utf8').on('data', data => output += data)
    }
    const result = new Promise((resolve, reject) => {
      ps.once('error', reject)
      ps.once('close', (code, signal) => resolve({ code, signal, output }))
    })
    const job = { ps, result }
    jobs.push(job)
    return job
  }
  const invoke = command => spawnJob(command).result
  t.after(async () => {
    await invoke('stop')
    for (const { ps } of jobs) {
      if (ps.exitCode === null && ps.signalCode === null) {
        ps.kill()
      }
    }
    await Promise.all(jobs.map(job => job.result))
    await rm(stateDir, { recursive: true, force: true })
  })
  function count() {
    return readFile(join(stateDir, 'spawned'), 'utf8').then(text => text.trim().split('\n').length)
  }
  return { spawnJob, invoke, config, env, count }
}

async function awaitPhase(invoke, regex) {
  const timeout = performance.now() + 12_000
  let result
  do {
    result = await invoke('status')
    if (result.code === 0 && regex.test(result.output)) {
      return result.output
    }
    await delay(30)
  } while (performance.now() < timeout)
  assert.fail(`未观察到 ${regex}：${JSON.stringify(result)}`)
}

async function succeeds(result, pattern) {
  const { code, output } = await result
  assert.equal(code, 0, output)
  assert.match(output, pattern)
}

async function refuses(result, pattern) {
  const { code, output } = await result
  assert.equal(code, 1, output)
  assert.match(output, pattern)
  assert.doesNotMatch(output, /已停止|unrelated-private-http-token/)
}

async function assertReleased(config) {
  const servers = await Promise.all([
    bind(createServer(), config.bridgePort, 'localhost'),
    bind(createServer(), config.httpPort),
    bind(createServer(), config.controlPort),
  ])
  await Promise.all(servers.map(close))
}

it('双方签名绑定操作与挑战；角色替换、重复执行和过期签名均被拒绝', async () => {
  const token = nonce()
  const calls = []
  const server = await bind(createControlServer(token, action => calls.push(action), 300, 1000))
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  function post(path, payload) {
    return new Promise((resolve, reject) => {
      const req = request({ agent, host: '127.0.0.1', port: server.address().port, method: 'POST', path }, (res) => {
        let body = ''
        res.setEncoding('utf8').on('data', chunk => body += chunk)
        res.once('end', () => resolve({ status: res.statusCode, body }))
        res.once('error', reject)
      })
      req.once('error', reject)
      req.end(JSON.stringify(payload))
    })
  }
  async function challenge(action) {
    const clientNonce = nonce()
    const reply = await post('/challenge', { action, clientNonce })
    assert.equal(reply.status, 200)
    const { challenge, proof: serverProof } = JSON.parse(reply.body)
    const prove = (role, operation = action) => createHmac('sha256', token)
      .update(JSON.stringify(['precision-speed/figma-control/v1', role, operation, clientNonce, challenge]))
      .digest('hex')
    assert.equal(serverProof, prove('server-challenge'))
    return { serverProof, prove }
  }
  try {
    const reflected = await challenge('stop')
    assert.equal((await post('/execute', { proof: reflected.serverProof })).status, 403)
    const mismatched = await challenge('stop')
    assert.equal((await post('/execute', { proof: mismatched.prove('client-command', 'status') })).status, 403)
    assert.deepEqual(calls, [])
    const valid = await challenge('stop')
    const proof = valid.prove('client-command')
    assert.equal((await post('/execute', { proof })).status, 200)
    assert.equal((await post('/execute', { proof })).status, 403)
    const expired = await challenge('stop')
    await delay(340)
    assert.equal((await post('/execute', { proof: expired.prove('client-command') })).status, 403)
    assert.deepEqual(calls, ['stop'])
  }
  finally {
    agent.destroy()
    await close(server)
  }
})

it('前台启动期可见，从另一进程停止，重复停止并在后台重新启动', async (t) => {
  const { spawnJob, invoke, config } = await setup(t, { startDelay: 550, shutdownDelay: 550 })
  const foreground = spawnJob('serve')
  await awaitPhase(invoke, /启动中（前台）/)
  const state = await awaitPhase(invoke, /运行中（前台）/)
  assert.match(state, /Desktop Bridge 尚未连接/)
  const stop = invoke('stop')
  await awaitPhase(invoke, /停止中（前台）/)
  await succeeds(stop, /均已释放/)
  await succeeds(foreground.result, /运行中（前台）/)
  await assertReleased(config)
  await succeeds(invoke('stop'), /三个端口均空闲/)
  await succeeds(invoke('status'), /未运行/)
  await succeeds(invoke('start'), /运行中（后台）/)
  await succeeds(invoke('stop'), /均已释放/)
  await assertReleased(config)
})

it('两个 start 和 serve/start 分别竞速时，每轮只启动一个上游，并复用实例', async (t) => {
  const { spawnJob, invoke, count } = await setup(t, { startDelay: 400, bridge: { fileName: '测试文件', fileKey: 'test-key' } })
  await Promise.all([succeeds(invoke('start'), /运行中（后台）/), succeeds(invoke('start'), /已连接：测试文件（test-key）/)])
  assert.equal(await count(), 1)
  await succeeds(invoke('stop'), /均已释放/)
  const foreground = spawnJob('serve')
  await succeeds(invoke('start'), /已连接：测试文件（test-key）/)
  assert.equal(await count(), 2)
  await succeeds(invoke('stop'), /均已释放/)
  assert.equal((await foreground.result).code, 0)
})

it('前台 Ctrl+C 停止受管上游', { skip: process.platform === 'win32' }, async (t) => {
  const { spawnJob, invoke, config } = await setup(t)
  const foreground = spawnJob('serve')
  await awaitPhase(invoke, /运行中（前台）/)
  foreground.ps.kill('SIGINT')
  await succeeds(foreground.result, /运行中（前台）/)
  await assertReleased(config)
})

it('超时不报告已停止，并可在正常退出后复查端口', async (t) => {
  const { invoke, config } = await setup(t, { stopTimeout: 140, shutdownDelay: 850 })
  await succeeds(invoke('start'), /运行中/)
  await refuses(invoke('stop'), /停止超时.*service\.log/)
  await awaitPhase(invoke, /停止中/)
  await awaitPhase(invoke, /未运行/)
  await assertReleased(config)
})

it('停止期间 HTTP 端口被接管时不报告三个端口已释放', async (t) => {
  const { invoke, config } = await setup(t, { releaseHttpEarly: true, shutdownDelay: 1250 })
  await succeeds(invoke('start'), /运行中/)
  const stopped = invoke('stop')
  await awaitPhase(invoke, /停止中/)
  const deadline = performance.now() + 900
  const marker = join(config.stateDir, 'http-released')
  while (!await readFile(marker).catch(() => undefined)) {
    assert.ok(performance.now() < deadline, '受管上游应先释放 HTTP 端口')
    await delay(20)
  }
  const replacement = await bind(createServer(), config.httpPort)
  try {
    await refuses(stopped, new RegExp(`${config.httpPort}.*端口仍被占用`))
    assert.ok(replacement.listening)
  }
  finally {
    await close(replacement)
  }
  await assertReleased(config)
})

for (const ipc of ['missing', 'wrong']) {
  it(`上游 IPC ${ipc} 时不宣告运行`, async (t) => {
    const { spawnJob, invoke, config } = await setup(t, { ipc, startupTimeout: 400 })
    const foreground = spawnJob('serve')
    await refuses(foreground.result, /IPC/)
    await succeeds(invoke('status'), /未运行/)
    await assertReleased(config)
  })
}

it('旧版或错误身份的管理监听拒停，不收到签名、令牌或重定向请求', async (t) => {
  const { invoke, config, spawnJob } = await setup(t)
  const foreground = spawnJob('serve')
  await awaitPhase(invoke, /运行中/)
  await succeeds(invoke('stop'), /均已释放/)
  assert.equal((await foreground.result).code, 0)
  for (const mode of ['legacy', 'fake', 'redirect', 'timeout']) {
    const messages = []
    const impostor = await bind(createHttpServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) {
        body += chunk
      }
      messages.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) })
      if (mode === 'legacy') {
        res.end('precision-speed-figma')
      }
      else if (mode === 'redirect') {
        res.writeHead(307, { Location: '/stop' }).end()
      }
      else if (mode === 'fake') {
        res.end(JSON.stringify({ challenge: '1'.repeat(64), proof: '2'.repeat(64) }))
      }
    }), config.controlPort)
    try {
      for (const command of ['start', 'status', 'stop']) {
        await refuses(invoke(command), new RegExp(`127.0.0.1:${config.controlPort}.*${mode === 'timeout' ? '超时' : '无法验证'}`))
      }
      assert.equal(impostor.listening, true)
      assert.equal(messages.length, 3)
      for (const message of messages) {
        assert.equal(message.path, '/challenge')
        assert.equal(message.auth, undefined)
        assert.deepEqual(Object.keys(message.body).sort(), ['action', 'clientNonce'])
      }
    }
    finally {
      await close(impostor)
    }
  }
})

it('管理端缺席时由桥或 HTTP 占用者继续监听，诊断不发送任何 HTTP 数据', async (t) => {
  const { invoke, config } = await setup(t)
  for (const [host, port] of [['localhost', config.bridgePort], ['127.0.0.1', config.httpPort]]) {
    const intruder = await bind(createServer((socket) => {
      socket.once('data', () => assert.fail('不应探测未知监听的内容'))
    }), port, host)
    try {
      for (const command of ['start', 'status', 'stop']) {
        await refuses(invoke(command), new RegExp(`${port}.*端口仍被占用`))
      }
      assert.equal(intruder.listening, true)
    }
    finally {
      await close(intruder)
    }
  }
})

it('真实锁定上游使用 IPC 报告固定监听；本地 HTTP 正常且插件副本不写入', async (t) => {
  const { invoke, config } = await setup(t, { childEntry: realUpstream })
  await succeeds(invoke('start'), /Desktop Bridge 尚未连接/)
  const endpoint = await fetch(`http://127.0.0.1:${config.httpPort}/mcp`, { redirect: 'error' })
  assert.equal(endpoint.status, 401)
  await endpoint.body?.cancel()
  await assert.rejects(readFile(join(config.stateDir, '.figma-console-mcp', 'plugin', 'manifest.json')), { code: 'ENOENT' })
  await succeeds(invoke('stop'), /均已释放/)
  await assertReleased(config)
})

it('真实上游预检之后遭遇固定桥端口冲突时不回退或终止占用者', async (t) => {
  const { config, env } = await setup(t)
  const known = await bind(createServer(socket => socket.end()), config.bridgePort, 'localhost')
  try {
    const child = spawn(process.execPath, [realUpstream], {
      env: { ...env, FIGMA_WS_HOST: 'localhost', FIGMA_WS_PORT: String(config.bridgePort), FIGMA_MCP_HTTP_PORT: String(config.httpPort) },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    })
    const messages = []
    let output = ''
    child.stderr.setEncoding('utf8').on('data', chunk => output += chunk)
    child.stdout.resume()
    child.on('message', value => messages.push(value))
    const exit = new Promise(resolve => child.once('close', resolve))
    assert.equal(await exit, 1, output)
    assert.deepEqual(messages, [])
    assert.match(output, /上游未能取得固定监听/)
    assert.doesNotMatch(output, /bound to fallback port|trying next in range/)
    const socket = createConnection({ host: 'localhost', port: config.bridgePort })
    await new Promise((resolve, reject) => socket.once('error', reject).once('connect', resolve))
    socket.destroy()
    const adjacent = await bind(createServer(), config.bridgePort + 1, 'localhost')
    await close(adjacent)
  }
  finally {
    await close(known)
  }
})
