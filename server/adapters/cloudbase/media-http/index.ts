import type { IncomingMessage, ServerResponse } from 'node:http'
import type { MediaReviewInbox, MediaReviewObservation } from './inbox.ts'
import type { WechatCallbackConfig } from './wechat.ts'
import { Buffer } from 'node:buffer'
import { deliverMediaReview } from './inbox.ts'
import { createWechatCallbackProtocol, InvalidWechatCallback } from './wechat.ts'

export type { MediaReviewConflict, MediaReviewInbox, MediaReviewInboxTransaction, MediaReviewResult, NewMediaReviewInboxEntry } from './inbox.ts'
export { mediaReviewInboxId } from './inbox.ts'

export interface WechatMediaCallbackOptions extends WechatCallbackConfig {
  inbox: MediaReviewInbox
  now: () => number
}

export const wechatMediaCallbackPath = '/wechat/message'
const maxBodyBytes = 64 * 1024
const maxRequestTargetBytes = 4096

class RequestRejected extends Error {
  readonly status: 413 | 415

  constructor(status: 413 | 415) {
    super('微信回调 HTTP 请求无效')
    this.status = status
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const contentType = req.headers['content-type']
  const contentEncoding = req.headers['content-encoding']
  if ((contentType && !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(contentType))
    || (contentEncoding && contentEncoding.toLowerCase() !== 'identity')) {
    throw new RequestRejected(415)
  }
  if (Number(req.headers['content-length']) > maxBodyBytes) {
    throw new RequestRejected(413)
  }

  const chunks: Buffer[] = []
  let bytes = 0
  try {
    // 保留连接直到发出 413，默认的迭代器会在提前退出时销毁请求。
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.length
      if (bytes > maxBodyBytes) {
        throw new RequestRejected(413)
      }
      chunks.push(buffer)
    }
  }
  catch (error) {
    if (error instanceof RequestRejected) {
      throw error
    }
    throw new InvalidWechatCallback(400)
  }
  return Buffer.concat(chunks, bytes)
}

function respond(res: ServerResponse, status: number, text: string): void {
  if (res.destroyed) {
    return
  }
  res.statusCode = status
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  if (status >= 400) {
    res.setHeader('Connection', 'close')
  }
  res.end(text)
}

export function createWechatMediaCallbackHandler({ inbox, now, ...config }: WechatMediaCallbackOptions) {
  const protocol = createWechatCallbackProtocol(config)

  return async function handleWechatMediaCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url ?? ''
    if (Buffer.byteLength(target) > maxRequestTargetBytes || target.includes('#')) {
      return respond(res, 400, 'invalid request')
    }
    const queryStart = target.indexOf('?')
    const path = queryStart === -1 ? target : target.slice(0, queryStart)
    if (path !== wechatMediaCallbackPath) {
      return respond(res, 404, 'not found')
    }
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST')
      return respond(res, 405, 'method not allowed')
    }

    const query = new URLSearchParams(queryStart === -1 ? '' : target.slice(queryStart + 1))
    let observation: MediaReviewObservation | null
    try {
      if (req.method === 'GET') {
        return respond(res, 200, protocol.verifyChallenge(query))
      }
      observation = protocol.readMessage(query, await readBody(req))
    }
    catch (error) {
      if (error instanceof InvalidWechatCallback || error instanceof RequestRejected) {
        return respond(res, error.status, 'invalid request')
      }
      return respond(res, 503, 'retry later')
    }
    if (observation) {
      try {
        await deliverMediaReview(inbox, observation, now())
      }
      catch {
        return respond(res, 503, 'retry later')
      }
    }

    respond(res, 200, 'success')
  }
}
