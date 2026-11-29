import { appendFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'

const config = JSON.parse(process.env.FIGMA_TEST_CONFIG)
const bridgePort = Number(process.env.FIGMA_WS_PORT)
const httpPort = Number(process.env.FIGMA_MCP_HTTP_PORT)
const servers = []
let stopping = false
async function shutdown() {
  if (stopping) {
    return
  }
  stopping = true
  if (config.releaseHttpEarly) {
    await new Promise(resolve => servers[1].close(resolve))
    appendFileSync(join(config.stateDir, 'http-released'), 'ready')
  }
  await delay(config.shutdownDelay ?? 40)
  process.exit(0)
}
process.on('disconnect', () => void shutdown())
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
process.on('message', (message) => {
  if (message.type === 'shutdown') {
    void shutdown()
  }
  if (message.type === 'probe') {
    process.send({ type: 'probe-result', id: message.id, ...config.bridge })
  }
})
async function start() {
  appendFileSync(join(config.stateDir, 'spawned'), 'child\n')
  await delay(config.startDelay ?? 30)
  if (stopping) {
    return
  }
  for (const [host, port] of [['localhost', bridgePort], ['127.0.0.1', httpPort]]) {
    const server = createServer(socket => socket.destroy())
    servers.push(server)
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve))
  }
  if (config.ipc !== 'missing') {
    process.send({ type: 'ready', bridgePort, httpPort: config.ipc === 'wrong' ? 1 : httpPort })
  }
}
void start()
