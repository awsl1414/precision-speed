import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import process from 'node:process'

const entry = import.meta.resolve('figma-console-mcp')
const entryHash = '224487aa5354dc915b1f2bc2d300b8a5ef0811c0186b5cee0acb8acea8376dd3'

async function loadManagedUpstream() {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', entry), 'utf8'))
  const source = readFileSync(new URL(entry), 'utf8')
  if (!nodeModule.registerHooks || !process.connected || pkg.version !== '2.1.1'
    || createHash('sha256').update(source).digest('hex') !== entryHash) {
    throw new Error('不支持当前 Node 或 figma-console-mcp 入口；请复核受管上游适配。')
  }

  // 只改写受管子进程中的锁定入口，避免上游访问其他进程、自动清理、回退端口或覆盖用户目录中的插件副本。
  const managedSource = source
    .replace('if (existsSync(sourcePluginDir)) {', 'if (false) {')
    .replace('cleanupStalePortFiles();', '')
    .replace('cleanupOrphanedProcesses(this.wsPreferredPort);', '')
    .replace('const portsToTry = getPortRange(this.wsPreferredPort);', 'const portsToTry = [this.wsPreferredPort];')
    .replace('evictOldestInstance(this.wsPreferredPort))', 'false)')
    .replace('this.wsReaperStop = startPeriodicReaper(this.wsPreferredPort);', '')
    .replace('discoverActiveInstances(this.wsPreferredPort)', '[]')
  let applied = false
  const hooks = nodeModule.registerHooks({
    load(url, context, nextLoad) {
      if (url !== entry) {
        return nextLoad(url, context)
      }
      applied = true
      return { format: 'module', source: managedSource, shortCircuit: true }
    },
  })
  try {
    const { LocalFigmaConsoleMCP } = await import(entry)
    if (!applied || typeof LocalFigmaConsoleMCP !== 'function') {
      throw new Error('受管上游入口未应用适配')
    }
    return LocalFigmaConsoleMCP
  }
  finally {
    hooks.deregister()
  }
}

async function runUpstream() {
  const LocalFigmaConsoleMCP = await loadManagedUpstream()
  if (!process.connected) {
    return
  }
  const server = new LocalFigmaConsoleMCP()
  let stopping = false
  let startup
  async function shutdown(code) {
    if (stopping) {
      return
    }
    stopping = true
    const deadline = setTimeout(() => process.exit(code), 5000)
    deadline.unref()
    try {
      await startup
      await server.shutdown()
    }
    finally {
      process.exit(code)
    }
  }
  process.on('SIGTERM', () => void shutdown(0))
  process.on('SIGINT', () => void shutdown(0))
  process.on('disconnect', () => void shutdown(0))
  process.on('message', async (message) => {
    if (message?.type === 'shutdown') {
      await shutdown(0)
    }
  })
  startup = server.start()
  await startup
  if (stopping) {
    return
  }
  const bridgePort = Number(process.env.FIGMA_WS_PORT)
  const httpPort = Number(process.env.FIGMA_MCP_HTTP_PORT)
  const bridgeAddress = server.wsServer?.address()
  const bridgeReady = bridgeAddress?.port === bridgePort
  const httpReady = server.httpEndpoint?.url === `http://127.0.0.1:${httpPort}/mcp`
  if (!bridgeReady || !httpReady) {
    const ports = [!bridgeReady && bridgePort, !httpReady && httpPort].filter(Boolean)
    console.error(`上游未能取得固定监听（端口：${ports.join('、')}）。`)
    await shutdown(1)
    return
  }
  process.on('message', async (message) => {
    if (message?.type !== 'probe' || stopping) {
      return
    }
    let fileInfo
    if (server.wsServer.isClientConnected()) {
      try {
        const result = await server.wsServer.sendCommand('GET_FILE_INFO', {}, 3000)
        fileInfo = result?.fileInfo
      }
      catch {}
    }
    if (process.connected && !stopping) {
      process.send({ type: 'probe-result', id: message.id, fileName: fileInfo?.fileName, fileKey: fileInfo?.fileKey })
    }
  })
  process.send({ type: 'ready', bridgePort, httpPort })
}

try {
  await runUpstream()
}
catch {
  console.error('无法启动受管 figma-console-mcp；请复核锁定版本、入口与 Node registerHooks 支持。')
  process.exitCode = 1
  process.disconnect?.()
}
