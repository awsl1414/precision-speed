import type { Buffer } from 'node:buffer'
import type { RoundIdentity } from '../../src/features/speed-test/candidate-round-contract.ts'
import type { MeasurementRequest, MeasurementRequestOptions, MeasurementRequestTask } from '../../src/platform/wechat/measurement-adapter.ts'
import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { test } from 'node:test'
import { createWechatMeasurementAdapter } from '../../src/platform/wechat/measurement-adapter.ts'
import { candidate, downloadSource, HOST, PORT } from './fixture.ts'

/*
 * 真实直链上的 Range 分段取证（不是日常用例）。
 *
 * 背景：直链（`download.source = "direct"`）认 `Range` 不认 `?size=`，客户端按响应级来源标签走
 * 自适应段长的 Range 分段读，每段要求 206，段间累计字节，到点或达预算即停。这组用例把
 * 真实适配器接到真实直链上，用 node:https 的流式正文模拟宿主的 onChunkReceived，验证：
 * 1. 请求带的是 `Range: bytes=<start>-<end>`，URL 上没有节点的 `?size=`；
 * 2. 每段回 206，读数只含窗口内实际读到的字节，不是整个文件；
 * 3. 结算时在途段停止，没有链路继续拉文件。
 *
 * 直链地址从环境注入，代码里不留任何具体主机名：`download.source = "direct"` 是「外部文件直链」
 * 这一种协议族，地址由部署方配置，任何一个认 Range 的公开大文件都是合法实例。真实文件地址
 * 会随 CDN 版本下线而失效，写进断言只会让用例过期。
 *
 * 默认跳过：`node --test tests/` 在断网环境执行，网络取证必须显式开启
 * （文件须大于 64 MiB 段长上限，否则第二条用例到不了字节预算）：
 *   PS_DIRECT_LIVE=1 PS_DIRECT_LIVE_URL=<直链文件地址> \
 *     node --test tests/speed-test-measurement/direct-download-live.test.ts
 * 本用例只证明适配器的 Range 分段与截止语义在真实响应上成立；微信宿主是否透传 `Range`
 * 头、是否按 `enableChunked` 回调分块仍需在真实 IDE/真机探测（见任务回执的未验证项）。
 */
const LIVE = process.env.PS_DIRECT_LIVE === '1'
const LIVE_URL = process.env.PS_DIRECT_LIVE_URL
const SKIP = !LIVE
  ? '需要网络取证：设置 PS_DIRECT_LIVE=1 与 PS_DIRECT_LIVE_URL=<直链文件地址>'
  : LIVE_URL ? undefined : '需要直链地址：设置 PS_DIRECT_LIVE_URL=<直链文件地址>'
const WINDOW_MS = 2_500
// 与适配器的 DOWNLOAD_USER_AGENT 同值：直链分支显式带 UA，宿主替身只模拟真实请求形状。
const DOWNLOAD_UA = 'precision-speed/1.0'
const WHOLE_BUDGET_BYTES = 10_000_000_000
const SMALL_BUDGET_BYTES = 64 * 1024 * 1024
const SEGMENT_BYTES = 64 * 1024 * 1024

interface Lane {
  url: string
  range?: string
  status?: number
  bytes: number
  aborted: boolean
  readonly listeners: ((result: { readonly data: ArrayBuffer }) => void)[]
}

function toArrayBuffer(chunk: Buffer): ArrayBuffer {
  return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer
}

// 宿主替身：真实 TLS 请求 + 流式正文。成功回调只在正文读完后触发，与微信一致；
// abort 销毁在途请求，模拟宿主中止传输。
// 注意部分直链主机对没有 User-Agent 的请求回 403（实测），因此适配器显式带 UA；这里不再另加。
function httpsRequester(lanes: Lane[]): MeasurementRequest {
  return (options: MeasurementRequestOptions): MeasurementRequestTask => {
    const lane: Lane = { url: options.url, range: options.header.range, bytes: 0, aborted: false, listeners: [] }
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
      lane.status = res.statusCode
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

// 直链文件的总字节数由服务端给出（`Content-Range: bytes 0-0/<total>`），不在用例里写死：
// 地址与文件都由环境注入，用例只依赖「公开可读、认 Range、大于段长上限」这几项性质。
function totalBytesOf(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const req = httpsRequest({
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers: { 'range': 'bytes=0-0', 'user-agent': DOWNLOAD_UA },
      agent: false,
      timeout: 20_000,
    }, (res) => {
      const header = String(res.headers['content-range'] ?? '')
      const total = Number(header.slice(header.lastIndexOf('/') + 1))
      res.destroy()
      if (res.statusCode !== 206) {
        reject(new Error(`直链应认 Range 并回 206，实际 ${res.statusCode}：${url}`))
        return
      }
      if (!Number.isSafeInteger(total) || total <= 0) {
        reject(new Error(`直链应回 Content-Range 总量，实际 ${header || '(缺失)'}：${url}`))
        return
      }
      resolve(total)
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('直链探量超时')))
    req.end()
  })
}

function liveUrl(): string {
  if (!LIVE_URL) {
    throw new Error('缺少 PS_DIRECT_LIVE_URL')
  }
  return LIVE_URL
}

// 本轮身份从注入的地址现算：主机名与端口是地址事实，不是来源取值。
function identityFor(url: string): RoundIdentity {
  const target = new URL(url)
  const explicitPort = target.port ? Number(target.port) : null
  return Object.freeze({
    snapshotVersion: 'direct-live',
    endpointFingerprint: 'direct-live-fingerprint',
    measurementRound: 'direct-live-round',
    download: Object.freeze(downloadSource({
      url,
      hostname: target.hostname,
      explicitPort,
      effectivePort: explicitPort ?? 443,
    })),
  })
}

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

test('真实直链按 Range 分段读取，到点用已读字节结算并停止在途段', {
  skip: SKIP,
  timeout: 60_000,
}, async () => {
  const url = liveUrl()
  // 探量同时是用例的前置条件检查：地址必须真认 Range，文件必须大于段长上限，
  // 否则第二条用例永远到不了 64 MiB 预算，失败会表现为时延而不是环境问题。
  const totalBytes = await totalBytesOf(url)
  assert.ok(totalBytes > SEGMENT_BYTES, `直链文件应大于段长上限 ${SEGMENT_BYTES}B，实际 ${totalBytes}B：${url}`)
  const { lanes, clock, adapter } = rig()
  const startedAt = performance.now()
  // 预算远大于窗口内能读到的量：这一段只能由截止时间结束。
  const limits = { deadlineMs: clock.now() + WINDOW_MS, maxBytes: WHOLE_BUDGET_BYTES }
  const fact = await adapter
    .open(candidate(), identityFor(url), limits)
    .download(limits)
    .result as Fact
  const settledAt = performance.now() - startedAt

  // 1. 分段请求：每段都带 Range，URL 上没有 `?size=`。
  assert.ok(lanes.length >= 1, '至少发出一段 Range 请求')
  for (const lane of lanes) {
    assert.ok(!lane.url.includes('size='), `直链请求不应带 ?size=，实际 ${lane.url}`)
    assert.match(lane.range ?? '', /^bytes=\d+-\d+$/, `每段都应带 Range，实际 ${lane.range}`)
  }
  // 2. 段间推进：从 0 开始逐段接续，每段长度不超过段长上限。
  // 段长自适应：首段是 1 MiB 探测段，此后上限 64 MiB（见 measurement-adapter 的段长说明）。
  const ranges = lanes.map(lane => lane.range!).map(range => range.slice('bytes='.length).split('-').map(Number))
  assert.equal(ranges[0]![0], 0)
  for (const [start, end] of ranges) {
    assert.ok(end! - start! + 1 <= SEGMENT_BYTES, `单段不应超过段长上限：${start}-${end}`)
  }
  // 段间必须首尾相接：重连不能跳过字节，否则读数会缺一段。
  for (let index = 1; index < ranges.length; index++) {
    assert.equal(ranges[index]![0], ranges[index - 1]![1]! + 1, '下一段必须从上一段末尾接续')
  }
  // 每段都应回 206；416 只会在文件读完后出现。
  for (const lane of lanes) {
    assert.ok(lane.status === 206 || lane.status === 416, `每段应回 206/416，实际 ${lane.status}`)
  }

  // 3. 到点结算：结算时刻在窗口附近，而不是文件读完之后；字节数远小于整文件。
  assert.ok(settledAt < WINDOW_MS + 4_000, `应在窗口附近结算，实际 ${Math.round(settledAt)}ms`)
  assert.equal(fact.direction, 'download')
  assert.equal(fact.validEnd, true)
  assert.ok(fact.effectiveBytes > 0, '窗口内应读到字节')
  assert.ok(fact.effectiveBytes <= WHOLE_BUDGET_BYTES)
  assert.ok(fact.effectiveBytes < totalBytes, `不应读完整个文件，实际 ${fact.effectiveBytes}/${totalBytes}B`)
  assert.ok(fact.elapsedMs > 0 && fact.elapsedMs <= WINDOW_MS, `读数耗时应落在窗口内，实际 ${fact.elapsedMs}`)

  // 4. 结算即停：最后一段被中止，没有链路继续拉文件。
  await new Promise(resolve => setTimeout(resolve, 300))
  const inFlight = lanes.at(-1)!
  assert.ok(inFlight.aborted, '在途段应被中止')
  const bytesAfterSettle = lanes.reduce((sum, lane) => sum + lane.bytes, 0)
  assert.ok(bytesAfterSettle < fact.effectiveBytes * 2 + 2 * SEGMENT_BYTES, `结算后不应继续大量收字节：结算 ${fact.effectiveBytes}B，随后 ${bytesAfterSettle}B`)

  // 候选与指纹仍按原样：下载源不是节点，指纹只覆盖 socket 与 upload。
  assert.equal(candidate().socket.hostname, HOST)
  assert.equal(candidate().socket.explicitPort, PORT)
})

test('同一真实直链上先达到字节预算就停，不等窗口', {
  skip: SKIP,
  timeout: 60_000,
}, async () => {
  const url = liveUrl()
  const totalBytes = await totalBytesOf(url)
  assert.ok(totalBytes > SMALL_BUDGET_BYTES, `直链文件应大于预算 ${SMALL_BUDGET_BYTES}B，实际 ${totalBytes}B：${url}`)
  const { lanes, clock, adapter } = rig()
  const startedAt = performance.now()
  // 窗口给足 10 秒，预算只给 64 MiB：结束只能来自字节上限。
  const limits = { deadlineMs: clock.now() + 10_000, maxBytes: SMALL_BUDGET_BYTES }
  const fact = await adapter
    .open(candidate(), identityFor(url), limits)
    .download(limits)
    .result as Fact
  const settledAt = performance.now() - startedAt

  for (const lane of lanes) {
    assert.ok(!lane.url.includes('size='), `直链请求不应带 ?size=，实际 ${lane.url}`)
    assert.match(lane.range ?? '', /^bytes=\d+-\d+$/)
  }
  assert.equal(fact.effectiveBytes, SMALL_BUDGET_BYTES, '达到预算即停，样本按预算封顶')
  assert.ok(settledAt < 10_000, `应在窗口之前结束，实际 ${Math.round(settledAt)}ms`)
  assert.ok(fact.elapsedMs > 0 && fact.elapsedMs < 10_000)
  await new Promise(resolve => setTimeout(resolve, 300))
  // 达预算后在途段被中止；已完整结束的段不再触发中止。
  assert.ok(lanes.at(-1)!.aborted, '达预算后在途段要停')
})
