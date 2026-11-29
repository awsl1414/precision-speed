import { Buffer } from 'node:buffer'
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Agent, createServer, request } from 'node:http'

const protocol = 'precision-speed/figma-control/v1'
const actions = ['status', 'probe', 'stop']
const isNonce = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export const nonce = () => randomBytes(32).toString('hex')
const sign = (token, domain, fields) => createHmac('sha256', token).update(JSON.stringify([protocol, domain, ...fields])).digest('hex')
const matches = (expected, actual) => isNonce(actual) && timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(actual, 'hex'))

async function readJson(stream) {
  let body = ''
  stream.setEncoding('utf8')
  for await (const chunk of stream) {
    body += chunk
    if (body.length > 4096) {
      throw new Error('管理消息过长')
    }
  }
  return JSON.parse(body)
}

export function createControlServer(token, operate, timeout, probeTimeout) {
  const challenges = new WeakMap()
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') {
        res.writeHead(404).end()
        return
      }
      const response = (value) => {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
      }
      if (req.url === '/challenge') {
        const { action, clientNonce } = await readJson(req)
        if (!actions.includes(action) || !isNonce(clientNonce)) {
          res.writeHead(400).end()
          return
        }
        const challenge = nonce()
        const fields = [action, clientNonce, challenge]
        challenges.set(req.socket, { fields, expires: performance.now() + timeout })
        response({ challenge, proof: sign(token, 'server-challenge', fields) })
        return
      }
      if (req.url === '/execute') {
        const state = challenges.get(req.socket)
        challenges.delete(req.socket)
        const { proof } = await readJson(req)
        if (!state || performance.now() > state.expires || !matches(sign(token, 'client-command', state.fields), proof)) {
          res.writeHead(403).end()
          return
        }
        const result = await operate(state.fields[0])
        const payload = JSON.stringify(result)
        response({ payload, proof: sign(token, 'server-result', [...state.fields, payload]) })
        return
      }
      res.writeHead(404).end()
    }
    catch {
      res.writeHead(400).end()
    }
  })
  server.keepAliveTimeout = timeout + 2000
  server.setTimeout(Math.max(timeout * 2, probeTimeout + 200), socket => socket.destroy())
  return server
}

export async function control({ host, port, readToken, action, timeout, probeTimeout }) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  function post(path, body, sameSocket, wait = timeout) {
    return new Promise((resolve, reject) => {
      const bodyText = JSON.stringify(body)
      const req = request({
        host,
        port,
        path,
        agent,
        method: 'POST',
        signal: AbortSignal.timeout(wait),
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyText) },
      }, async (res) => {
        try {
          if (res.statusCode !== 200) {
            res.destroy()
            throw new Error('管理请求未获接受')
          }
          const socket = res.socket
          resolve({ value: await readJson(res), socket })
        }
        catch (error) {
          reject(error)
        }
      })
      req.on('error', reject)
      req.once('socket', (socket) => {
        // 同一个连接才能沿用对端证明；端口在两次请求之间换手时不能发送签名。
        if (sameSocket && socket !== sameSocket) {
          req.destroy(Object.assign(new Error('认证连接已关闭'), { code: 'ECONNABORTED' }))
          return
        }
        req.end(bodyText)
      })
    })
  }

  try {
    const clientNonce = nonce()
    let reply
    try {
      reply = await post('/challenge', { action, clientNonce })
    }
    catch (error) {
      if (error.code === 'ECONNREFUSED') {
        return undefined
      }
      throw error
    }
    const token = readToken()
    const { challenge, proof } = reply.value
    const fields = [action, clientNonce, challenge]
    if (!token || !isNonce(challenge) || !matches(sign(token, 'server-challenge', fields), proof)) {
      throw new Error('管理端身份不符')
    }
    const { value } = await post('/execute', { proof: sign(token, 'client-command', fields) }, reply.socket, action === 'probe' ? probeTimeout : timeout)
    if (typeof value.payload !== 'string' || !matches(sign(token, 'server-result', [...fields, value.payload]), value.proof)) {
      throw new Error('管理响应身份不符')
    }
    return JSON.parse(value.payload)
  }
  finally {
    agent.destroy()
  }
}
