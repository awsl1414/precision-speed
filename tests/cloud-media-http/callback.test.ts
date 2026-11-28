import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 回调测试与云函数测试都使用 Node 内置运行器。
import { test } from 'node:test'
import { createWechatMediaCallbackHandler, mediaReviewInboxId, wechatMediaCallbackPath } from '../../server/adapters/cloudbase/media-http/index.ts'
import { appId, encodingAESKey, encrypt, fixedMediaCiphertext, fixedMediaSignature, localServer, mediaEvent, memoryInbox, nowMs, officialCiphertext, officialSignature, otherAppId, postPath, sign, token, traceId } from './fixture.ts'

const officialGetQuery = 'signature=f464b24fc39322e44b38aa78f5edd27bd1441696&timestamp=1714036504&nonce=1514711492'
const invalidSignature = '0'.repeat(40)

test('GET 按微信官方向量验证，并原样回显 echostr 文本', async (t) => {
  const server = await localServer({ appId: otherAppId, token: 'AAAAA', encodingAESKey: 'A'.repeat(43) })
  t.after(server.close)
  const echo = ' 004375120948345356249 +&%微信 '
  const response = await server.send('GET', `${wechatMediaCallbackPath}?${officialGetQuery}&echostr=${encodeURIComponent(echo)}`)
  assert.equal(response.status, 200)
  assert.equal(response.text, echo)
  assert.equal(response.headers['content-type'], 'text/plain; charset=utf-8')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(server.store.transactions, 0)
})

test('GET 拒绝签名错误、重复参数、缺失回显及超限', async (t) => {
  const server = await localServer({ token: 'AAAAA' })
  t.after(server.close)
  for (const [query, status] of [
    [`${officialGetQuery.replace(/^signature=[a-f0-9]+/, `signature=${invalidSignature}`)}&echostr=7`, 401],
    [`${officialGetQuery}&echostr=7&nonce=1514711492`, 400],
    [`${officialGetQuery}&echostr=7&echostr=8`, 400],
    [officialGetQuery, 400],
    [`${officialGetQuery}&echostr=${'a'.repeat(513)}`, 400],
    [`${officialGetQuery}&echostr=7&extra=${'a'.repeat(4096)}`, 400],
  ] as const) {
    const response = await server.send('GET', `${wechatMediaCallbackPath}?${query}`)
    assert.equal(response.status, status)
    assert.equal(response.text, 'invalid request')
  }
  assert.equal(server.store.transactions, 0)
})

test('微信官方 POST 安全模式向量通过解密并确认其他合法事件', async (t) => {
  const server = await localServer({ appId: otherAppId, token: 'AAAAA', encodingAESKey: 'A'.repeat(43) })
  t.after(server.close)
  const path = `${postPath(officialCiphertext, officialSignature)}&signature=6c5c811b55cc85e0e1b54100749188c20beb3f5d`
  const response = await server.send('POST', path, [JSON.stringify({ ToUserName: 'gh_97417a04a28d', Encrypt: officialCiphertext })])
  assert.equal(response.status, 200)
  assert.equal(response.text, 'success')
  assert.equal(server.store.transactions, 0)
})

test('固定媒体密文只记录最小审核字段，收件不依赖 trace 映射', async (t) => {
  const server = await localServer()
  t.after(server.close)
  const response = await server.post(fixedMediaCiphertext, postPath(fixedMediaCiphertext, fixedMediaSignature))
  assert.equal(response.status, 200)
  assert.equal(response.text, 'success')
  const id = mediaReviewInboxId(appId, traceId)
  assert.match(id, /^[a-f0-9]{64}$/)
  assert.notEqual(id, mediaReviewInboxId(otherAppId, traceId))
  assert.notEqual(id, mediaReviewInboxId(appId, traceId.toUpperCase()))
  assert.deepEqual(server.store.rows(), [{
    id,
    appId,
    traceId,
    result: { version: 2, errorCode: 0, suggest: 'pass' },
    state: 'pending',
    receivedAtMs: nowMs,
    nextRunAtMs: nowMs,
    purgeAtMs: nowMs + 172_800_000,
  }])
})

test('乱序 trace 和并发重发各保留一条收件记录，忽略投递和诊断元数据的变化', async (t) => {
  let time = nowMs
  const server = await localServer({ now: () => time })
  t.after(server.close)
  const traces = ['trace-3', 'trace-1', 'trace-2']
  const callbacks = traces.map(trace_id => encrypt(mediaEvent({ trace_id })))
  const results = await Promise.all(callbacks.flatMap(ciphertext => [server.post(ciphertext), server.post(ciphertext)]))
  assert.ok(results.every(response => response.status === 200 && response.text === 'success'))
  time += 200
  const repeated = await server.post(encrypt(mediaEvent({ trace_id: 'trace-1', CreateTime: nowMs / 1000, result: { suggest: 'pass', label: 20001 }, detail: [{ strategy: 'private-diagnostic' }] })))
  assert.equal(repeated.text, 'success')
  assert.equal(server.store.inserts, 3)
  assert.equal(server.store.conflicts, 0)
  assert.deepEqual(new Set(server.store.rows().map(row => row.traceId)), new Set(traces))
  assert.ok(server.store.rows().every(row => row.receivedAtMs === nowMs))
})

test('同一 trace 的相异结果持久标记冲突，后续重放保持冲突信息', async (t) => {
  let time = nowMs
  const server = await localServer({ now: () => time })
  t.after(server.close)
  const pass = encrypt(mediaEvent())
  const risky = encrypt(mediaEvent({ result: { suggest: 'risky' } }))
  assert.equal((await server.post(pass)).status, 200)
  time++
  const duplicates = await Promise.all([server.post(risky), server.post(risky)])
  assert.ok(duplicates.every(response => response.status === 200 && response.text === 'success'))
  time++
  assert.equal((await server.post(pass)).text, 'success')
  assert.equal((await server.post(encrypt(mediaEvent({ result: { suggest: 'review' } })))).text, 'success')
  assert.equal(server.store.inserts, 1)
  assert.equal(server.store.conflicts, 1)
  assert.deepEqual(server.store.rows().map(row => ({ state: row.state, result: row.result, conflict: row.conflict })), [{
    state: 'conflict',
    result: { version: 2, errorCode: 0, suggest: 'pass' },
    conflict: { result: { version: 2, errorCode: 0, suggest: 'risky' }, receivedAtMs: nowMs + 1 },
  }])
})

test('有明确错误码、其他版本及未知建议的合法回调均可收件', async (t) => {
  const server = await localServer()
  t.after(server.close)
  const cases = [
    [mediaEvent({ trace_id: 'error', errcode: -1008, result: null, errmsg: 'private diagnostics' }), { version: 2, errorCode: -1008, suggest: null }],
    [mediaEvent({ trace_id: 'future-version', version: 3 }), { version: 3, errorCode: 0, suggest: null }],
    [mediaEvent({ trace_id: 'future-suggestion', result: { suggest: 'future' } }), { version: 2, errorCode: 0, suggest: null }],
    [mediaEvent({ trace_id: 'review', result: { suggest: 'review' } }), { version: 2, errorCode: 0, suggest: 'review' }],
  ] as const
  for (const [event, result] of cases) {
    assert.equal((await server.post(encrypt(event))).text, 'success')
    assert.deepEqual(server.store.rows().find(row => row.traceId === event.trace_id)?.result, result)
  }
})

test('POST 拒绝错误验签、错误接收 AppID 和不合规的安全模式请求', async (t) => {
  const server = await localServer()
  t.after(server.close)
  const valid = postPath(fixedMediaCiphertext)
  const expected = [
    [postPath(fixedMediaCiphertext, invalidSignature), fixedMediaCiphertext, 401],
    [postPath(fixedMediaCiphertext, sign()), fixedMediaCiphertext, 401],
    [valid.replace('msg_signature=', 'signature='), fixedMediaCiphertext, 400],
    [`${valid}&msg_signature=${fixedMediaSignature}`, fixedMediaCiphertext, 400],
    [valid.replace('encrypt_type=aes', 'encrypt_type=raw'), fixedMediaCiphertext, 400],
    [valid.replace('timestamp=1714112445', 'timestamp=01714112445'), fixedMediaCiphertext, 401],
    [valid.replace('nonce=415670741', 'nonce=NaN'), fixedMediaCiphertext, 400],
    [valid, encrypt(mediaEvent()), 401],
  ] as const
  for (const [path, ciphertext, status] of expected) {
    const response = await server.post(ciphertext, path)
    assert.equal(response.status, status)
    assert.equal(response.text, 'invalid request')
  }
  assert.equal((await server.post(encrypt(mediaEvent(), { receiver: otherAppId }))).status, 401)
  assert.equal((await server.post(encrypt(mediaEvent({ appid: otherAppId })))).status, 401)
  assert.equal(server.store.transactions, 0)
})

test('已验签的无效编码、帧长度、填充及消息字段仍被拒绝', async (t) => {
  const server = await localServer()
  t.after(server.close)
  for (const ciphertext of [
    `${fixedMediaCiphertext}\n`,
    `${fixedMediaCiphertext.slice(0, -1)}5`,
    Buffer.alloc(16, 1).toString('base64'),
    encrypt(mediaEvent(), { editFrame: (frame) => { frame.writeUInt32BE(0xFFFF_FFFF, 16) } }),
    encrypt(mediaEvent(), { editFrame: (frame) => { frame[frame.length - 1] = 0 } }),
    encrypt(mediaEvent(), { editFrame: (frame) => { frame[frame.length - 2] = 0 } }),
    encrypt(mediaEvent(), { receiver: `${appId}extra` }),
    encrypt(Buffer.from([0x7B, 0xFF, 0x7D])),
    encrypt(Buffer.from('{')),
    encrypt([]),
    encrypt({}),
    encrypt(mediaEvent({ MsgType: 'text' })),
    encrypt(mediaEvent({ Event: undefined })),
    encrypt(mediaEvent({ appid: undefined })),
    encrypt(mediaEvent({ trace_id: '../object/path' })),
    encrypt(mediaEvent({ trace_id: 'a'.repeat(129) })),
    encrypt(mediaEvent({ version: '2' })),
    encrypt(mediaEvent({ errcode: 0.5 })),
    encrypt(mediaEvent({ result: undefined })),
    encrypt(mediaEvent({ result: { suggest: ['pass'] } })),
  ]) {
    assert.equal((await server.post(ciphertext)).status, 400)
  }
  assert.equal(server.store.transactions, 0)
})

test('HTTP 层限制路由、媒体类型和两种传输方式的请求体', async (t) => {
  const server = await localServer()
  t.after(server.close)
  const path = postPath(fixedMediaCiphertext)
  const method = await server.send('PUT', path)
  assert.equal(method.status, 405)
  assert.equal(method.headers.allow, 'GET, POST')
  assert.equal((await server.send('POST', '/%77echat/message')).status, 404)
  assert.equal((await server.send('POST', path, ['<xml/>'], { 'Content-Type': 'text/xml' })).status, 415)
  assert.equal((await server.send('POST', path, ['{}'], { 'Content-Encoding': 'gzip' })).status, 415)
  assert.equal((await server.send('POST', path, ['{'])).status, 400)
  assert.equal((await server.send('POST', path, [JSON.stringify(mediaEvent())])).status, 400)
  assert.equal((await server.send('POST', path, [JSON.stringify({ ...mediaEvent(), Encrypt: fixedMediaCiphertext })])).status, 400)
  assert.equal((await server.send('POST', path, [], { 'Content-Length': 65_537 })).status, 413)
  assert.equal((await server.send('POST', path, [Buffer.alloc(65_536), 'a'])).status, 413)
  assert.equal(server.store.transactions, 0)

  const body = JSON.stringify({ Encrypt: fixedMediaCiphertext }).padEnd(65_536)
  assert.equal((await server.send('POST', path, [body], { 'Content-Type': 'application/json; charset=UTF-8' })).text, 'success')
})

test('只有事务确认后才返回 success，提交失败和结果未知均可重试', async (t) => {
  const server = await localServer()
  t.after(server.close)
  const { store } = server
  const atCommit = Promise.withResolvers<void>()
  const finishCommit = Promise.withResolvers<void>()
  store.beforeCommit = async () => {
    atCommit.resolve()
    await finishCommit.promise
  }
  let acknowledged = false
  const pending = server.post(fixedMediaCiphertext).then((response) => {
    acknowledged = true
    return response
  })
  await atCommit.promise
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(acknowledged, false)
    assert.deepEqual(store.rows(), [])
  }
  finally {
    finishCommit.resolve()
  }
  assert.equal((await pending).text, 'success')

  const next = encrypt(mediaEvent({ trace_id: 'retry' }))
  store.beforeCommit = () => {
    throw new Error(`private-open-id ${token} private/object/key`)
  }
  const failed = await server.post(next)
  assert.equal(failed.status, 503)
  assert.equal(failed.text, 'retry later')
  assert.equal(store.rows().length, 1)

  store.beforeCommit = undefined
  store.afterCommit = () => {
    throw new Error('commit acknowledgement lost')
  }
  assert.equal((await server.post(next)).status, 503)
  assert.equal(store.rows().length, 2)

  store.afterCommit = undefined
  assert.equal((await server.post(next)).text, 'success')
  assert.equal(store.inserts, 2)
})

test('冲突回退后允许重试，失败期间保留首次结果', async (t) => {
  const server = await localServer()
  t.after(server.close)
  const { store } = server
  assert.equal((await server.post(fixedMediaCiphertext)).text, 'success')
  store.beforeCommit = () => {
    throw new Error('write conflict')
  }
  const risky = encrypt(mediaEvent({ result: { suggest: 'risky' } }))
  assert.equal((await server.post(risky)).status, 503)
  assert.equal(store.rows()[0]?.state, 'pending')
  assert.equal(store.rows()[0]?.result.suggest, 'pass')

  store.beforeCommit = undefined
  assert.equal((await server.post(risky)).text, 'success')
  assert.equal(store.rows()[0]?.state, 'conflict')
  assert.equal(store.conflicts, 1)
})

test('配置错误即时失败，时钟错误可重试且不写入', async (t) => {
  const options = { appId, token, encodingAESKey, inbox: memoryInbox().inbox, now: () => nowMs }
  for (const config of [{ appId: 'touristappid' }, { token: '' }, { encodingAESKey: `${encodingAESKey.slice(0, -1)}9` }]) {
    assert.throws(() => createWechatMediaCallbackHandler({ ...options, ...config }), { message: '微信回调配置无效' })
  }
  const server = await localServer({ now: () => Number.NaN })
  t.after(server.close)
  assert.equal((await server.post(fixedMediaCiphertext)).status, 503)
  assert.equal(server.store.transactions, 0)
})
