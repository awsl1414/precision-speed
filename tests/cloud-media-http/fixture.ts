import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http'
import type { MediaReviewConflict, MediaReviewInbox, NewMediaReviewInboxEntry, WechatMediaCallbackOptions } from '../../server/adapters/cloudbase/media-http/index.ts'
import { Buffer } from 'node:buffer'
import { createCipheriv, createHash } from 'node:crypto'
import { createServer, request } from 'node:http'
import { createWechatMediaCallbackHandler, wechatMediaCallbackPath } from '../../server/adapters/cloudbase/media-http/index.ts'

export const appId = 'wx4019422773c0513e'
export const otherAppId = 'wxba5fad812f8e6fb9'
export const token = 'CallbackFixture'
export const encodingAESKey = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8'
export const timestamp = '1714112445'
export const nonce = '415670741'
export const traceId = '60f96f1d-3845297a-1976a3ae'
export const nowMs = 1_790_000_000_000

export const fixedMediaCiphertext = '4j/AuRx71kQlxVlzbpsMWDL4YiBVT9uuMa/QjXlQE8FGrWXaMXantd8vUQiiRFxB7GH190sq9SyGCsggSr6WwGgHksuVmVvvjO7V2VPoBw2IdG1I5NtK1Ndr06O8zSRzmxIjCN72Dx29qLHA4cFUzIAm4iEIIseJOmkbG+dfF1pUQMs7+sTgYO7tV2lfLeF3HhfB5J2Ndchzd9e8mspwZwIlI46I3QHiiZZUJmmQeSrs/yDErbUFgMdddThqbjXl5obgqfL+zCdsbNxi5oCPAyugt80RO7d3EcTBOiTRSDbAyNLSCBmkdjeklsF8Pmt56do0sruOK7XqKyjGiG6fWB06bfk5uYM5KqwAhqBcK1MioWSI0jKvJd6qfHeerU6sWKnV5qhKM2VDv2gs5EFWH5UzTXH2wz88TnBqaFtyeYU='
export const fixedMediaSignature = '5ff15549a7fa76e2b26e45ccb04ee5a8a143ba7f'
export const officialCiphertext = '+qdx1OKCy+5JPCBFWw70tm0fJGb2Jmeia4FCB7kao+/Q5c/ohsOzQHi8khUOb05JCpj0JB4RvQMkUyus8TPxLKJGQqcvZqzDpVzazhZv6JsXUnnR8XGT740XgXZUXQ7vJVnAG+tE8NUd4yFyjPy7GgiaviNrlCTj+l5kdfMuFUPpRSrfMZuMcp3Fn2Pede2IuQrKEYwKSqFIZoNqJ4M8EajAsjLY2km32IIjdf8YL/P50F7mStwntrA2cPDrM1kb6mOcfBgRtWygb3VIYnSeOBrebufAlr7F9mFUPAJGj04='
export const officialSignature = '046e02f8204d34f8ba5fa3b1db94908f3df2e9b3'

export function mediaEvent(fields: Record<string, unknown> = {}) {
  return {
    ToUserName: 'gh_test',
    FromUserName: 'private-open-id',
    CreateTime: Number(timestamp),
    MsgType: 'event',
    Event: 'wxa_media_check',
    appid: appId,
    trace_id: traceId,
    version: 2,
    errcode: 0,
    result: { suggest: 'pass', label: 100 },
    ...fields,
  }
}

export function encrypt(message: unknown, options: { receiver?: string, editFrame?: (frame: Buffer) => void } = {}) {
  const bytes = Buffer.isBuffer(message) ? message : Buffer.from(JSON.stringify(message))
  const prefix = Buffer.from('fedcba9876543210\0\0\0\0')
  prefix.writeUInt32BE(bytes.length, 16)
  const unpadded = Buffer.concat([prefix, bytes, Buffer.from(options.receiver ?? appId)])
  const padding = 32 - unpadded.length % 32
  const frame = Buffer.concat([unpadded, Buffer.alloc(padding, padding)])
  options.editFrame?.(frame)
  const key = Buffer.from(`${encodingAESKey}=`, 'base64')
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16)).setAutoPadding(false)
  return Buffer.concat([cipher.update(frame), cipher.final()]).toString('base64')
}

export function sign(...parts: string[]): string {
  return createHash('sha1').update([timestamp, nonce, token, ...parts].sort().join('')).digest('hex')
}

export function postPath(ciphertext: string, signature = sign(ciphertext)): string {
  return `${wechatMediaCallbackPath}?${new URLSearchParams({ timestamp, nonce, msg_signature: signature, encrypt_type: 'aes', openid: 'private-query-open-id' })}`
}

type StoredEntry = Omit<NewMediaReviewInboxEntry, 'state'> & {
  state: 'pending' | 'conflict'
  conflict?: MediaReviewConflict
}

export function memoryInbox() {
  let entries = new Map<string, StoredEntry>()
  let previous = Promise.resolve()
  const fixture = {
    transactions: 0,
    inserts: 0,
    conflicts: 0,
    beforeCommit: undefined as (() => void | Promise<void>) | undefined,
    afterCommit: undefined as (() => void) | undefined,
    rows: () => [...entries.values()],
    inbox: {
      async transaction(work) {
        fixture.transactions++
        const turn = previous
        const { promise, resolve: release } = Promise.withResolvers<void>()
        previous = promise
        await turn
        try {
          const draft = new Map(entries)
          let inserts = 0
          let conflicts = 0
          await work({
            get: async id => draft.get(id) ?? null,
            async insert(entry) {
              if (draft.has(entry.id)) {
                throw new Error('duplicate document')
              }
              draft.set(entry.id, entry)
              inserts++
            },
            async markConflict(id, conflict) {
              const entry = draft.get(id)
              if (!entry || entry.conflict) {
                throw new Error('conflict transition failed')
              }
              draft.set(id, { ...entry, state: 'conflict', conflict })
              conflicts++
            },
          })
          await fixture.beforeCommit?.()
          entries = draft
          fixture.inserts += inserts
          fixture.conflicts += conflicts
          fixture.afterCommit?.()
        }
        finally {
          release()
        }
      },
    } satisfies MediaReviewInbox,
  }
  return fixture
}

export async function localServer(options: Partial<WechatMediaCallbackOptions> = {}) {
  const store = memoryInbox()
  const server = createServer(createWechatMediaCallbackHandler({
    appId,
    token,
    encodingAESKey,
    inbox: store.inbox,
    now: () => nowMs,
    ...options,
  }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('本地 HTTP 服务没有监听端口')
  }
  const { port } = address

  function send(method: string, path: string, body: (string | Buffer)[] = [], headers?: OutgoingHttpHeaders) {
    return new Promise<{ status: number | undefined, text: string, headers: IncomingHttpHeaders }>((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, method, path, headers }, (response) => {
        let text = ''
        response.setEncoding('utf-8')
        response.on('data', (chunk) => {
          text += chunk
        })
        response.on('end', () => resolve({ status: response.statusCode, text, headers: response.headers }))
        response.on('error', reject)
      })
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(new Error('本地 HTTP 测试超时')))
      for (const chunk of body) {
        req.write(chunk)
      }
      req.end()
    })
  }

  return {
    store,
    send,
    post: (ciphertext: string, path = postPath(ciphertext)) => send('POST', path, [JSON.stringify({ Encrypt: ciphertext })], { 'Content-Type': 'application/json' }),
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  }
}
