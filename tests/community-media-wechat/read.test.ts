import type { HubMediaHttpRequest } from '../../src/features/community-media/platform.ts'
import type { ImageReadScope } from '../../src/features/community-media/read.ts'
import type { WechatImageReadHost } from '../../src/platform/wechat/community-image-read.ts'
import assert from 'node:assert/strict'

import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { communityMediaPath, communityMediaRoutes } from '../../src/features/community-media/hub-media-contract.ts'
import { createWechatCommunityImageReader } from '../../src/platform/wechat/community-image-read.ts'

// 可信目标由装配层固定；字节地址由服务端按应用键拼装。
const target = { origin: 'https://hub.example', appPath: '/api/v1/apps/precision-speed' }
const postId = 'post-1'
const imageId = 'image-2'
const bytePath = `${target.appPath}${communityMediaPath(communityMediaRoutes.imageBytes(imageId, 'thumb'))}`
const temp = 'wxfile://tmp_photo.png'
const publicScope = { view: 'public' } as const
const mine = { view: 'mine', sessionToken: 'owner-session' } as const
const report = { view: 'report', reportId: 'report-1', sessionToken: 'owner-session' } as const

function grant(url = bytePath, token = 'ticket-1', expiresAtMs = 400_000) {
  return { status: 201, body: { token, expiresAtMs, images: [{ imageId, url }] } }
}

function fixture(
  initial: unknown = grant(),
  configured: { origin?: string, appPath?: string } | undefined = target,
  /** 让图票请求跨过一个宏任务再结算，便于观察「404 后重取一次」的次序。 */
  staged = false,
) {
  let response = initial
  let now = 100_000
  let aborts = 0
  const calls: { request: HubMediaHttpRequest, aborted: number }[] = []
  const downloads: Parameters<NonNullable<WechatImageReadHost['downloadFile']>>[0][] = []
  const previews: { urls: string[], current: string, showmenu: boolean }[] = []
  const released: string[] = []
  const port = createWechatCommunityImageReader({
    target: configured ? { origin: configured.origin ?? target.origin, appPath: configured.appPath ?? target.appPath } : undefined,
    send: (request) => {
      const item = { request, aborted: 0 }
      calls.push(item)
      return {
        promise: (staged ? setImmediate().then(() => response) : Promise.resolve(response)) as Promise<{ status: number, body?: unknown }>,
        abort: () => {
          item.aborted++
          aborts++
        },
      }
    },
    now: () => now,
    createActionKey: () => 'action-read',
  }, {
    downloadFile(options) {
      downloads.push(options)
      return {
        abort() {
          aborts++
          options.fail()
        },
      }
    },
    previewImage(options) {
      previews.push({ urls: options.urls, current: options.current, showmenu: options.showmenu })
      options.success()
    },
    getFileSystemManager: () => ({ unlink: ({ filePath }) => released.push(filePath) }),
  }, () => true)
  return {
    port,
    calls,
    downloads,
    previews,
    released,
    get aborts() { return aborts },
    read: (scope: ImageReadScope = publicScope) => port.download({ postId, imageId, variant: 'thumb', scope }),
    reply(next: unknown) { response = next },
    advance(ms: number) { now += ms },
  }
}

test('先取图票再取字节：请求自带图票 Bearer，视图按范围分级且带动作键', async () => {
  const f = fixture()
  for (const [index, scope] of [publicScope, mine, report].entries()) {
    const file = f.read(scope)
    await setImmediate()
    assert.deepEqual(f.calls[index].request, {
      path: communityMediaPath(communityMediaRoutes.imageGrants(postId)),
      method: 'POST',
      // 设计文件把图票签发标为必须带 `Idempotency-Key` 的 POST。
      headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/json', 'Idempotency-Key': 'action-read' },
      body: {
        imageIds: [imageId],
        variant: 'thumb',
        view: scope.view,
        ...(scope.view === 'report' ? { reportId: scope.reportId } : {}),
      },
    })
    const { url, header, success } = f.downloads[index]
    assert.equal(url, `${target.origin}${bytePath}`)
    assert.deepEqual(header, { Authorization: 'Bearer ticket-1' })
    success({ statusCode: 200, tempFilePath: temp })
    assert.equal(await file.promise, temp)
    await f.port.preview({ paths: [temp], current: temp, scope })
    assert.deepEqual(f.previews[index], { urls: [temp], current: temp, showmenu: scope.view === 'public' })
    f.port.release(temp)
  }
  assert.deepEqual(f.released, [temp, temp, temp])
})

test('拒绝异常图票地址、凭证、变体与文件路径', async () => {
  const absolute = `${target.origin}${bytePath}`
  for (const value of [
    // 回包地址必须逐字等于应用根下的规范路径：换主机、换变体、带查询、带换行都不接受。
    grant(absolute.replace('https://hub.example', 'https://hub.example.other')),
    grant(absolute.replace('/thumb', '/full')),
    grant(`${absolute}?token=credential`),
    grant(`${absolute}\n`),
    grant(absolute.replace('/api/v1/apps/precision-speed', '/api/v1/apps/other-app')),
    grant(absolute, 'ticket\r\nInjection'),
    grant(absolute, 'ticket', 100_000),
    { status: 201, body: { token: 'ticket', expiresAtMs: 400_000, images: [{ imageId, url: absolute }, { imageId, url: absolute }] } },
    { status: 201, body: { token: 'ticket', expiresAtMs: 400_000, images: [{ imageId: 'image-9', url: absolute }] } },
  ]) {
    const f = fixture(value)
    await assert.rejects(f.read().promise)
    assert.deepEqual(f.downloads, [])
  }
  const unconfigured = fixture(grant(), { origin: 'http://hub.example' })
  await assert.rejects(unconfigured.read().promise)
  assert.equal(unconfigured.calls.length, 0)
  await assert.rejects(unconfigured.port.preview({ paths: ['https://hub.example/remote.png'], current: 'https://hub.example/remote.png', scope: publicScope }))
  const traversal = fixture()
  const request = traversal.read()
  await setImmediate()
  traversal.downloads[0].success({ statusCode: 200, tempFilePath: 'http://tmp/../usr/other-user-file' })
  await assert.rejects(request.promise)
})

test('图票过期按 404 重取一次授权；仍失败即停止重试并回收响应文件', async () => {
  // 换一次答复：第一次 404，之后签发成功。
  const f = fixture({ status: 404 }, target, true)
  const file = f.read()
  await setImmediate()
  f.reply(grant())
  await setImmediate()
  await setImmediate()
  // 404 之后只再签一次，签发成功后即可取字节。
  assert.equal(f.calls.length, 2)
  assert.equal(f.downloads.length, 1)
  f.downloads[0].success({ statusCode: 200, tempFilePath: temp })
  assert.equal(await file.promise, temp)

  const exhausted = fixture({ status: 404 }, target, true)
  await assert.rejects(exhausted.read().promise)
  // 第二次仍 404 就停止重试，不再发第三次。
  assert.equal(exhausted.calls.length, 2)
  assert.equal(exhausted.downloads.length, 0)

  const revoked = fixture()
  const revokedFile = revoked.read()
  await setImmediate()
  revoked.downloads[0].success({ statusCode: 404, tempFilePath: temp })
  await assert.rejects(revokedFile.promise)
  // 字节 404 不做自动重取：失权就是失权。
  assert.equal(revoked.calls.length, 1)
  assert.deepEqual(revoked.released, [temp])
})

test('取消授权与下载后，迟到结果不会交给界面', async () => {
  const f = fixture()
  const beforeGrant = f.read()
  beforeGrant.abort()
  await assert.rejects(beforeGrant.promise)
  assert.equal(f.downloads.length, 0)
  // 授权请求本身也要被中止，不能只丢结果。
  assert.equal(f.calls[0].aborted, 1)

  const transferring = f.read(mine)
  await setImmediate()
  transferring.abort()
  await assert.rejects(transferring.promise)
  f.downloads[0].success({ statusCode: 200, tempFilePath: temp })
  assert.deepEqual(f.released, [temp])
})

test('列表并发受控，刷新时取消排队项不会补发授权', async () => {
  const f = fixture()
  const requests = Array.from({ length: 7 }, () => f.read())
  const all = Promise.allSettled(requests.map(request => request.promise))
  await setImmediate()
  assert.equal(f.calls.length, 4)
  assert.equal(f.downloads.length, 4)
  requests.slice(4).forEach(request => request.abort())
  f.downloads.forEach(options => options.success({ statusCode: 200, tempFilePath: temp }))
  const results = await all
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 4)
  assert.equal(f.calls.length, 4)
})

test('无成员会话时私有范围直接拒绝，不发图票请求', async () => {
  const calls: HubMediaHttpRequest[] = []
  const port = createWechatCommunityImageReader({
    target,
    send: (request) => {
      calls.push(request)
      return { promise: Promise.resolve(grant()), abort() {} }
    },
  }, {
    downloadFile: () => ({ abort() {} }),
    getFileSystemManager: () => ({ unlink() {} }),
  }, () => false)
  await assert.rejects(port.download({ postId, imageId, variant: 'thumb', scope: mine }).promise, /invalid-request/u)
  await assert.rejects(port.download({ postId, imageId, variant: 'thumb', scope: report }).promise, /invalid-request/u)
  // 游客范围不受会话影响。
  assert.deepEqual(calls, [])
})
