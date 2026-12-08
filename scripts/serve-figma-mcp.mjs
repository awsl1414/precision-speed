import { spawn } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { control, createControlServer, nonce } from './figma-mcp-control.mjs'

const bridgeHost = 'localhost'
const host = '127.0.0.1'
const upstream = fileURLToPath(new URL('./figma-mcp-upstream.mjs', import.meta.url))

function listen(server, hostname, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: hostname, port, exclusive: true }, () => {
      server.off('error', reject)
      resolve()
    })
  })
}

function checkPort(hostname, port, timeout) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: hostname, port, signal: AbortSignal.timeout(timeout) })
    socket.once('connect', () => {
      socket.destroy()
      reject(Object.assign(new Error('端口已有监听'), { code: 'EADDRINUSE' }))
    })
    socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
  })
}

function readToken(path) {
  try {
    const token = readFileSync(path, 'utf8')
    if (!/^[0-9a-f]{64}$/.test(token)) {
      throw new Error('本机管理令牌格式无效')
    }
    return token
  }
  catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
  }
}

function createToken(stateDir, path) {
  const existing = readToken(path)
  if (existing) {
    return existing
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const temporary = join(stateDir, `control-token-${nonce()}`)
  writeFileSync(temporary, nonce(), { flag: 'wx', mode: 0o600 })
  try {
    // 先写完再发布，否则并发启动可能读到空文件或不完整令牌。
    linkSync(temporary, path)
  }
  catch (error) {
    if (error.code !== 'EEXIST') {
      throw error
    }
  }
  finally {
    unlinkSync(temporary)
  }
  return readToken(path)
}

export async function run(command = process.argv[2] ?? 'serve', {
  bridgePort = 9223,
  httpPort = 9300,
  controlPort = 9301,
  stateDir = join(homedir(), '.precision-speed', 'figma-mcp'),
  childEntry = upstream,
  startupTimeout = 10_000,
  stopTimeout = 8_000,
  requestTimeout = 1000,
  interval = 100,
} = {}) {
  const logFile = join(stateDir, 'service.log')
  const tokenFile = join(stateDir, 'control-token')
  const probeTimeout = 3600
  const addresses = [[bridgeHost, bridgePort], [host, httpPort], [host, controlPort]]
  const instance = nonce()
  const logHint = `后台日志：${logFile}（前台请查看启动终端）`

  function unknown(address, note = '无法验证监听归属') {
    const port = address.split(':').at(-1)
    const hint = process.platform === 'win32'
      ? `Get-NetTCPConnection -LocalPort ${port} -State Listen | Select-Object LocalAddress,LocalPort`
      : process.platform === 'darwin' ? `lsof -nP -iTCP:${port} -sTCP:LISTEN -Fn` : `ss -ltn 'sport = :${port}'`
    return new Error(`${address}：${note}。未接管或终止未知监听；请从原终端或客户端正常退出占用者。排查：${hint}`)
  }

  async function checkPorts(ports = addresses) {
    for (const [hostname, port] of ports) {
      try {
        const ips = hostname === bridgeHost ? (await lookup(hostname, { all: true })).map(item => item.address) : [hostname]
        for (const ip of new Set(ips)) {
          await checkPort(ip, port, requestTimeout)
        }
      }
      catch (error) {
        throw unknown(`${hostname}:${port}`, error.code === 'EADDRINUSE' ? '端口仍被占用，未确认释放' : '无法确认端口可用')
      }
    }
  }

  async function manage(action) {
    try {
      const state = await control({ host, port: controlPort, readToken: () => readToken(tokenFile), action, timeout: requestTimeout, probeTimeout })
      if (!state) {
        return undefined
      }
      if (!['starting', 'running', 'stopping'].includes(state.phase) || !['前台', '后台'].includes(state.mode)
        || !/^[0-9a-f]{64}$/.test(state.instance)) {
        throw new Error('无效管理响应')
      }
      return state
    }
    catch (error) {
      if (['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(error.code)) {
        await checkPorts([[host, controlPort]])
        return undefined
      }
      throw unknown(`${host}:${controlPort}`, error.name === 'AbortError' ? '管理认证或操作超时' : '管理身份或响应无法验证')
    }
  }

  function report(state) {
    const labels = { starting: '启动中', running: '运行中', stopping: '停止中' }
    console.log(`共享 Figma MCP：${labels[state.phase]}（${state.mode}）。`)
    if (state.phase !== 'running') {
      return
    }
    const { fileName, fileKey } = state
    if (typeof fileName === 'string' && typeof fileKey === 'string') {
      const safe = value => value.replace(/\p{Cc}/gu, ' ')
      console.log(`Desktop Bridge 已连接：${safe(fileName)}（${safe(fileKey)}）`)
    }
    else {
      console.log('Desktop Bridge 尚未连接或探针未通过。请在 Figma Desktop 打开目标文件并运行插件。')
    }
  }

  async function reportRunning(state) {
    if (state.phase === 'running') {
      const checked = await manage('probe')
      if (checked?.instance !== state.instance) {
        throw new Error(`管理实例已变化，请重新检查状态。${logHint}`)
      }
      state = checked
    }
    report(state)
  }

  async function waitForStart() {
    const deadline = performance.now() + startupTimeout
    let state
    do {
      state = await manage('status')
      if (state && state.phase !== 'starting') {
        await reportRunning(state)
        return
      }
      await delay(interval)
    } while (performance.now() < deadline)
    if (state) {
      report(state)
      return
    }
    await checkPorts()
    throw new Error(`未确认共享 Figma MCP 启动。${logHint}`)
  }

  async function serve(mode) {
    const token = createToken(stateDir, tokenFile)
    let phase = 'starting'
    let child
    let stopRequested = false
    let readyTimer
    let childFailure
    const pendingProbes = new Map()
    function stop() {
      if (stopRequested) {
        return
      }
      stopRequested = true
      phase = 'stopping'
      for (const finish of pendingProbes.values()) {
        finish()
      }
      if (child?.connected) {
        // Windows 的 kill 不提供 SIGTERM 的正常退出语义；受管子进程通过 IPC 关闭。
        child.send({ type: 'shutdown' }, () => {})
      }
    }
    const supervisor = createControlServer(token, async (action) => {
      let bridge
      if (action === 'stop') {
        stop()
      }
      if (action === 'probe' && phase === 'running' && child?.connected) {
        const id = nonce()
        bridge = await new Promise((resolve) => {
          let timer
          const finish = (result) => {
            clearTimeout(timer)
            pendingProbes.delete(id)
            resolve(result)
          }
          timer = setTimeout(finish, probeTimeout - 200)
          pendingProbes.set(id, finish)
          child.send({ type: 'probe', id }, error => error && finish())
        })
      }
      return { instance, phase, mode, ...bridge }
    }, requestTimeout, probeTimeout)

    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
    try {
      try {
        await listen(supervisor, host, controlPort)
      }
      catch (error) {
        if (error.code !== 'EADDRINUSE') {
          throw error
        }
        if (mode === '前台') {
          await waitForStart()
        }
        return
      }
      await checkPorts(addresses.slice(0, 2))
      if (stopRequested) {
        return
      }
      child = spawn(process.execPath, [childEntry], {
        env: {
          ...process.env,
          FIGMA_ACCESS_TOKEN: '',
          FIGMA_WS_HOST: bridgeHost,
          FIGMA_WS_PORT: String(bridgePort),
          FIGMA_MCP_HTTP_PORT: String(httpPort),
        },
        stdio: ['pipe', 'inherit', 'inherit', 'ipc'],
        windowsHide: true,
      })
      child.stdin.on('error', () => {})
      const exited = new Promise((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => resolve({ code, signal }))
      })
      function failChild(reason) {
        childFailure = reason
        stop()
      }
      readyTimer = setTimeout(() => {
        if (phase === 'starting') {
          failChild(`上游启动超时：未通过 IPC 确认 ${bridgePort}、${httpPort} 的监听`)
        }
      }, startupTimeout)
      child.on('message', (message) => {
        if (message?.type === 'ready' && phase === 'starting') {
          if (message.bridgePort !== bridgePort || message.httpPort !== httpPort) {
            failChild(`上游 IPC 就绪消息不符合固定端口 ${bridgePort}、${httpPort}`)
            return
          }
          clearTimeout(readyTimer)
          phase = 'running'
          console.log(`共享 Figma MCP：运行中（${mode}），HTTP ${host}:${httpPort}/mcp，桥接 ${bridgeHost}:${bridgePort}。`)
        }
        else if (message?.type === 'probe-result' && phase === 'running') {
          pendingProbes.get(message.id)?.({ fileName: message.fileName, fileKey: message.fileKey })
        }
      })
      child.on('disconnect', () => {
        if (phase === 'starting') {
          childFailure ??= '上游退出或断开 IPC，未确认固定监听'
        }
        else if (phase === 'running') {
          childFailure ??= '上游 IPC 已断开'
        }
        phase = 'stopping'
      })
      const { code, signal } = await exited
      const plannedExit = stopRequested && signal === 'SIGINT'
      if (phase === 'starting' || childFailure || (code !== 0 && !plannedExit)) {
        throw new Error(`${childFailure ?? '受管上游非正常退出'}。${logHint}`)
      }
    }
    finally {
      clearTimeout(readyTimer)
      for (const finish of pendingProbes.values()) {
        finish()
      }
      if (supervisor.listening) {
        await new Promise(resolve => supervisor.close(resolve))
      }
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
    }
  }

  async function status() {
    const state = await manage('status')
    if (state) {
      await reportRunning(state)
      return
    }
    await checkPorts()
    console.log('共享 Figma MCP：未运行。')
  }

  async function start() {
    if (await manage('status')) {
      await waitForStart()
      return
    }
    try {
      await checkPorts()
    }
    catch (error) {
      if (await manage('status')) {
        await waitForStart()
        return
      }
      throw error
    }
    createToken(stateDir, tokenFile)
    const log = openSync(logFile, 'a', 0o600)
    try {
      const worker = spawn(process.execPath, [process.argv[1], 'background'], {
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
    await waitForStart()
  }

  async function stop() {
    const state = await manage('stop')
    if (!state) {
      await checkPorts()
      console.log('共享 Figma MCP 已停止，三个端口均空闲。')
      return
    }
    const deadline = performance.now() + stopTimeout
    do {
      const current = await manage('status').catch((error) => {
        throw new Error(`未确认停止。${error.message} ${logHint}`, { cause: error })
      })
      if (!current) {
        await checkPorts().catch((error) => {
          throw new Error(`未确认停止。${error.message} ${logHint}`, { cause: error })
        })
        console.log('共享 Figma MCP 已停止，管理、HTTP 和桥接端口均已释放。')
        return
      }
      if (current.instance !== state.instance) {
        throw new Error(`管理端口 ${host}:${controlPort} 已由另一实例监听，未确认三个端口已释放。${logHint}`)
      }
      await delay(interval)
    } while (performance.now() < deadline)
    throw new Error(`停止超时：管理端口 ${host}:${controlPort} 的实例仍在退出，未确认三个端口已释放。${logHint}`)
  }

  switch (command) {
    case 'serve': return serve('前台')
    case 'background': return serve('后台')
    case 'start': return start()
    case 'status': return status()
    case 'stop': return stop()
    default: throw new Error(`未知命令：${command}`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] ?? 'serve'
  try {
    await run(command)
  }
  catch (error) {
    console.error(`[figma:${command}] ${error.message}`)
    process.exitCode = 1
  }
}
