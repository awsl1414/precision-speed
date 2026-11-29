import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const bridgeHost = 'localhost'
const bridgePort = 9223
const httpHost = '127.0.0.1'
const httpPort = 9300
const controlPort = 9301
const mcpUrl = `http://${httpHost}:${httpPort}/mcp`
const controlUrl = `http://${httpHost}:${controlPort}`
const stateDir = join(homedir(), '.precision-speed', 'figma-mcp')
const tokenFile = join(stateDir, 'control-token')
const logFile = join(stateDir, 'service.log')

function listen(server, host, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host, port }, () => {
      server.off('error', reject)
      resolve()
    })
  }).catch((error) => {
    if (error.code === 'EADDRINUSE') {
      throw new Error(`${host}:${port} 已被占用。请复用共享服务，或从原会话正常退出旧实例后重试。`, { cause: error })
    }
    throw error
  })
}

async function checkPort(host, port) {
  const server = createServer()
  await listen(server, host, port)
  await new Promise(resolve => server.close(resolve))
}

function getControlToken(create = false) {
  if (create) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    try {
      writeFileSync(tokenFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
    }
    catch (error) {
      if (error.code !== 'EEXIST') {
        throw error
      }
    }
  }
  try {
    const token = readFileSync(tokenFile, 'utf8')
    if (/^[0-9a-f]{64}$/.test(token)) {
      return token
    }
    throw new Error(`控制令牌无效：${tokenFile}`)
  }
  catch (error) {
    if (!create && error.code === 'ENOENT') {
      return undefined
    }
    throw error
  }
}

async function control(action, token = getControlToken()) {
  if (!token) {
    return false
  }
  let response
  try {
    response = await fetch(`${controlUrl}/${action}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(1000),
    })
  }
  catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') {
      return false
    }
    throw error
  }
  if (!response.ok || await response.text() !== 'precision-speed-figma') {
    throw new Error('控制端口不是本项目服务，未停止任何进程。')
  }
  return true
}

async function serve(token) {
  let child
  let stopping = false
  const stop = () => {
    stopping = true
    child?.kill('SIGTERM')
  }
  const supervisor = token && createHttpServer((request, response) => {
    if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${token}` || !['/ping', '/stop'].includes(request.url)) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { Connection: 'close' }).end('precision-speed-figma')
    if (request.url === '/stop') {
      stop()
    }
  })
  if (supervisor) {
    await listen(supervisor, httpHost, controlPort)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    // 上游会在桥端口冲突时改绑其他端口；共享服务需要让插件始终连到约定的端口。
    await checkPort(bridgeHost, bridgePort)
    await checkPort(httpHost, httpPort)
    if (stopping) {
      return
    }
    child = spawn(process.execPath, [fileURLToPath(import.meta.resolve('figma-console-mcp'))], {
      env: {
        ...process.env,
        FIGMA_ACCESS_TOKEN: '',
        FIGMA_WS_HOST: bridgeHost,
        FIGMA_WS_PORT: String(bridgePort),
        FIGMA_MCP_HTTP_PORT: String(httpPort),
      },
      // 无人值守时仍须保持 stdin 打开，否则上游把 EOF 当成 MCP 客户端离开并退出。
      stdio: ['pipe', 'inherit', 'inherit'],
    })
    child.stdin.on('error', () => {})
    const exit = new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', code => resolve(code ?? (stopping ? 0 : 1)))
    })
    process.exitCode = await exit
  }
  finally {
    supervisor?.close()
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

async function probe() {
  let session
  const headers = {
    'Accept': 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    ...(process.env.FIGMA_MCP_HTTP_TOKEN && { Authorization: `Bearer ${process.env.FIGMA_MCP_HTTP_TOKEN}` }),
  }
  async function rpc(body) {
    const response = await fetch(mcpUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', ...body }),
      signal: AbortSignal.timeout(2500),
    })
    if (!response.ok) {
      throw new Error(`MCP 返回 HTTP ${response.status}`)
    }
    session ||= response.headers.get('mcp-session-id')
    const text = await response.text()
    if (!text) {
      return undefined
    }
    const data = text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? text
    const message = JSON.parse(data)
    if (message.error) {
      throw new Error(message.error.message)
    }
    return message.result
  }
  try {
    const init = await rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'precision-speed', version: '1' } } })
    if (session) {
      headers['Mcp-Session-Id'] = session
    }
    headers['MCP-Protocol-Version'] = init.protocolVersion
    await rpc({ method: 'notifications/initialized' })
    const result = await rpc({ id: 2, method: 'tools/call', params: { name: 'figma_get_status', arguments: { probe: true } } })
    const status = JSON.parse(result.content[0].text)
    if (status._mcp !== 'figma-console-mcp' || status.transport?.websocket?.port !== String(bridgePort) || status.transport?.websocket?.portFallbackUsed) {
      throw new Error('端点没有使用约定的 Figma Desktop Bridge 端口。')
    }
    return status
  }
  finally {
    if (session) {
      await fetch(mcpUrl, { method: 'DELETE', headers, signal: AbortSignal.timeout(1000) }).catch(() => {})
    }
  }
}

async function start() {
  const token = getControlToken(true)
  if (await control('ping', token)) {
    await showStatus()
    return
  }
  await checkPort(bridgeHost, bridgePort)
  await checkPort(httpHost, httpPort)
  const log = openSync(logFile, 'a', 0o600)
  let worker
  try {
    worker = spawn(process.execPath, [process.argv[1], 'background'], {
      env: { ...process.env, PRECISION_FIGMA_CONTROL_TOKEN: token },
      detached: true,
      stdio: ['ignore', log, log],
      windowsHide: true,
    })
    await new Promise((resolve, reject) => {
      worker.once('spawn', resolve)
      worker.once('error', reject)
    })
    worker.unref()
  }
  finally {
    closeSync(log)
  }
  for (let attempt = 0; attempt < 30; attempt++) {
    if (await control('ping', token)) {
      const status = await probe().catch(() => undefined)
      if (status) {
        printStatus(status)
        return
      }
    }
    else if (worker.exitCode !== null || worker.signalCode !== null) {
      break
    }
    await delay(200)
  }
  throw new Error(`未确认共享 MCP 启动。请用 pnpm figma:status 检查，日志：${logFile}`)
}

function printStatus(status) {
  if (status.transport.active === 'websocket' && status.setup?.probeResult?.success) {
    console.log(`Desktop Bridge 已连接：${status.currentFileName}（${status.currentFileKey}）`)
  }
  else {
    console.log('共享 MCP 已启动，Desktop Bridge 探针未通过。请在 Figma Desktop 打开目标文件并运行插件。')
  }
}

async function showStatus() {
  try {
    printStatus(await probe())
  }
  catch (error) {
    throw new Error(`无法验证 ${mcpUrl}：${error.cause?.message ?? error.message}。后台日志：${logFile}`, { cause: error })
  }
}

async function stopBackground() {
  if (!await control('stop')) {
    console.log('本项目没有可停止的后台实例。前台实例请在原终端按 Ctrl+C。')
    return
  }
  for (let attempt = 0; attempt < 40; attempt++) {
    if (!await control('ping')) {
      await checkPort(bridgeHost, bridgePort)
      await checkPort(httpHost, httpPort)
      console.log('已停止后台 Figma MCP，桥接与 HTTP 端口已释放。')
      return
    }
    await delay(200)
  }
  throw new Error(`尚未确认后台服务停止，日志：${logFile}`)
}

const command = process.argv[2] ?? 'serve'
try {
  switch (command) {
    case 'serve':
      await serve()
      break
    case 'start':
      await start()
      break
    case 'status':
      await showStatus()
      break
    case 'stop':
      await stopBackground()
      break
    case 'background': {
      const token = process.env.PRECISION_FIGMA_CONTROL_TOKEN
      if (!token || token !== getControlToken()) {
        throw new Error('请用 pnpm figma:start 启动后台服务。')
      }
      delete process.env.PRECISION_FIGMA_CONTROL_TOKEN
      await serve(token)
      break
    }
    default: throw new Error(`未知命令：${command}`)
  }
}
catch (error) {
  console.error(`[figma:${command}] ${error.message}`)
  process.exitCode = 1
}
