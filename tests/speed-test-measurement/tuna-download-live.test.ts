import type { Buffer } from 'node:buffer'
import type { RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { MeasurementRequest, MeasurementRequestOptions, MeasurementRequestTask } from '../../src/platform/wechat/measurement-adapter.ts'
import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { test } from 'node:test'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { candidate, downloadSource, HOST, PORT } from './fixture.ts'

/*
 * 真实镜像上的截止中止取证（不是日常用例）。
 *
 * 背景：下载源改为批次级之后，默认源是 TUNA 镜像。镜像忽略 `?size=` 提示，回的是整个
 * 2.9 GB 文件，也没有为客户端准备的分块边界，所以「读到预算或到点就停」只能靠
 * limits.deadlineMs 生效，不能等 success/complete。这组用例把真实适配器接到真实镜像上，
 * 用 node:https 的流式正文模拟宿主的 onChunkReceived，验证：
 * 1. 请求确实带了 size 提示，而镜像回的是整个文件（content-length 远大于提示值）；
 * 2. 到点前就结算，且读数只含窗口内实际读到的字节，不是整个文件；
 * 3. 结算时四条连接全部停止，没有链路继续拉文件。
 *
 * 默认跳过：`node --test tests/` 在断网环境执行，网络取证必须显式开启：
 *   PS_TUNA_LIVE=1 node --test tests/speed-test-measurement/tuna-download-live.test.ts
 * 本用例只证明适配器的截止语义在真实响应上成立；微信宿主对 content-length 响应的
 * 分块回执行为仍需在真实 IDE/真机探测（见任务回执的未验证项）。
 */
const LIVE = process.env.PS_TUNA_LIVE === '1'
const DOWNLOAD_URL = 'https://mirrors.tuna.tsinghua.edu.cn/ubuntu-releases/26.04/ubuntu-26.04-live-server-amd64.iso'
const WHOLE_FILE_BYTES = 2_918_598_656
const WINDOW_MS = 2_500
const WHOLE_BUDGET_BYTES = 10_000_000_000
const SMALL_BUDGET_BYTES = 64 * 1024 * 1024

interface Lane {
  url: string
  contentLength?: number
  bytes: number
  aborted: boolean
  readonly listeners: ((result: { readonly data: ArrayBuffer }) => void)[]
}

function toArrayBuffer(chunk: Buffer): ArrayBuffer {
  return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer
}

// 宿主替身：真实 TLS 请求 + 流式正文。成功回调只在正文读完后触发，与微信一致；
// abort 销毁在途请求，模拟宿主中止传输。
// 注意镜像对没有 User-Agent 的请求回 403（实测），因此适配器显式带 UA；这里不再另加。
function httpsRequester(lanes: Lane[]): MeasurementRequest {
  return (options: MeasurementRequestOptions): MeasurementRequestTask => {
    const lane: Lane = { url: options.url, bytes: 0, aborted: false, listeners: [] }
    lanes.push(lane)
    const target = new URL(options.url)
    let settled = false
    const finish = (deliver: () => void) => {
      if (settled) {
        return
      }
      settled = true
      deliver()
      options.complete()
    }
    const req = httpsRequest({
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: options.method,
      headers: { ...options.header },
      agent: false,
      timeout: options.timeout,
    }, (res) => {
      const length = res.headers['content-length']
      if (typeof length === 'string') {
        lane.contentLength = Number(length)
      }
      res.on('data', (chunk: Buffer) => {
        if (settled) {
          return
        }
        lane.bytes += chunk.byteLength
        for (const listener of lane.listeners) {
          listener({ data: toArrayBuffer(chunk) })
        }
      })
      res.on('end', () => {
        finish(() => options.success({ statusCode: res.statusCode ?? 0, data: new ArrayBuffer(0), header: res.headers }))
      })
      res.on('error', () => finish(() => options.fail({ errMsg: 'download:response error' })))
    })
    req.on('error', () => finish(() => options.fail({ errMsg: 'download:request error' })))
    req.on('timeout', () => finish(() => options.fail({ errMsg: 'download:timeout' })))
    req.end()
    return {
      abort() {
        lane.aborted = true
        req.destroy()
      },
      onChunkReceived(listener) {
        lane.listeners.push(listener)
      },
      offChunkReceived(listener) {
        if (!listener) {
          lane.listeners.length = 0
          return
        }
        const index = lane.listeners.indexOf(listener)
        if (index >= 0) {
          lane.listeners.splice(index, 1)
        }
      },
    }
  }
}

const identity: RoundIdentity = Object.freeze({
  snapshotVersion: 'tuna-live',
  endpointFingerprint: 'tuna-live-fingerprint',
  measurementRound: 'tuna-live-round',
  download: Object.freeze(downloadSource({
    url: DOWNLOAD_URL,
    hostname: 'mirrors.tuna.tsinghua.edu.cn',
    explicitPort: null,
    effectivePort: 443,
  })),
})

interface Fact {
  readonly effectiveBytes: number
  readonly elapsedMs: number
  readonly direction: string
  readonly validEnd: boolean
}

function rig() {
  const lanes: Lane[] = []
  const clock = {
    now: () => performance.now(),
    schedule(delayMs: number, callback: () => void) {
      const timer = setTimeout(callback, Math.max(0, delayMs))
      return () => clearTimeout(timer)
    },
  }
  const adapter = createWechatMeasurementAdapter({
    clock,
    request: httpsRequester(lanes),
    connectSocket() {
      throw new Error('live download test never opens a socket')
    },
  })
  return { lanes, clock, adapter }
}

test('真实镜像忽略 ?size= 提示时，下载按截止时间中止并用已读字节结算', {
  skip: LIVE ? undefined : '需要网络取证：设置 PS_TUNA_LIVE=1',
  timeout: 60_000,
}, async () => {
  const { lanes, clock, adapter } = rig()
  const startedAt = performance.now()
  // 预算远大于窗口内能读到的量：这一段只能由截止时间结束，正是 TUNA 那种「回整个文件」的源。
  const limits = { deadlineMs: clock.now() + WINDOW_MS, maxBytes: WHOLE_BUDGET_BYTES }
  const fact = await adapter
    .open(candidate(), identity, limits)
    .download(limits)
    .result as Fact
  const settledAt = performance.now() - startedAt
  const contentLength = lanes[0]?.contentLength

  // 1. 提示被忽略：请求按 1/4 预算要 2.5 GB，镜像回的是整个 2.9 GB 文件。
  assert.ok(lanes[0]?.url.includes(`?size=${Math.ceil(WHOLE_BUDGET_BYTES / 4)}`), lanes[0]?.url)
  assert.ok(typeof contentLength === 'number' && contentLength > WHOLE_FILE_BYTES / 2, `镜像应回整个文件，实际 content-length=${contentLength}`)
  assert.ok(lanes.every(lane => lane.contentLength === contentLength), '四条连接都应看到同一份整文件')

  // 2. 到点结算：结算时刻在窗口附近，而不是文件读完之后；字节数远小于整文件。
  assert.ok(settledAt < WINDOW_MS + 4_000, `应在窗口附近结算，实际 ${Math.round(settledAt)}ms`)
  assert.equal(fact.direction, 'download')
  assert.equal(fact.validEnd, true)
  assert.ok(fact.effectiveBytes > 0, '窗口内应读到字节')
  assert.ok(fact.effectiveBytes <= WHOLE_BUDGET_BYTES)
  assert.ok(fact.effectiveBytes < WHOLE_FILE_BYTES, `不应读完整个文件，实际 ${fact.effectiveBytes}`)
  assert.ok(fact.elapsedMs > 0 && fact.elapsedMs <= WINDOW_MS, `读数耗时应落在窗口内，实际 ${fact.elapsedMs}`)

  // 3. 结算即停：四条连接都被中止，没有链路继续拉文件。
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(lanes.length, 4)
  assert.ok(lanes.every(lane => lane.aborted), '每条连接都应被中止')
  const bytesAfterSettle = lanes.reduce((sum, lane) => sum + lane.bytes, 0)
  assert.ok(bytesAfterSettle < fact.effectiveBytes * 2 + 8 * 1024 * 1024, `结算后不应继续大量收字节：结算 ${fact.effectiveBytes}B，随后 ${bytesAfterSettle}B`)

  // 候选与指纹仍按原样：下载源不是节点，指纹只覆盖 socket 与 upload。
  assert.equal(candidate().socket.hostname, HOST)
  assert.equal(candidate().socket.explicitPort, PORT)
})

test('同一镜像上先达到字节预算就停，不等窗口', {
  skip: LIVE ? undefined : '需要网络取证：设置 PS_TUNA_LIVE=1',
  timeout: 60_000,
}, async () => {
  const { lanes, clock, adapter } = rig()
  const startedAt = performance.now()
  // 窗口给足 10 秒，预算只给 64 MiB：结束只能来自字节上限。
  const limits = { deadlineMs: clock.now() + 10_000, maxBytes: SMALL_BUDGET_BYTES }
  const fact = await adapter
    .open(candidate(), identity, limits)
    .download(limits)
    .result as Fact
  const settledAt = performance.now() - startedAt

  assert.equal(fact.effectiveBytes, SMALL_BUDGET_BYTES, '达到预算即停，样本按预算封顶')
  assert.ok(settledAt < 10_000, `应在窗口之前结束，实际 ${Math.round(settledAt)}ms`)
  assert.ok(fact.elapsedMs > 0 && fact.elapsedMs < 10_000)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.ok(lanes.every(lane => lane.aborted), '达预算后四条连接都要停')
})
