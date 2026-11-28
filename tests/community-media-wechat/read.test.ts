import type { ImageReadScope } from '../../src/features/community-media/read.ts'
import type { WechatImageReadHost } from '../../src/platform/wechat/community-image-read.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目使用 Node 自带运行器验证固定输入。
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createWechatCloudRuntime } from '../../src/platform/wechat/cloud-runtime.ts'
import { createWechatCommunityImageReader } from '../../src/platform/wechat/community-image-read.ts'
import { cloudHost, failure, success } from '../community-client/fixture.ts'

const origin = 'https://images.example.test'
const postId = 'post-1'
const imageId = 'image-2'
const endpoint = `${origin}/v1/community/image/${imageId}/thumb`
const temp = 'wxfile://tmp_photo.png'
const publicScope = { view: 'public' } as const
const mine = { view: 'mine', sessionToken: 'owner-session' } as const
const report = { view: 'report', reportId: 'report-1', sessionToken: 'owner-session' } as const

function grant(url = endpoint, token = 'capability-1', expiresAtMs = 92_500, id = imageId) {
  return success({ token, expiresAtMs, images: [{ imageId: id, url }] })
}

function fixture(initialResponse: unknown = grant(), configuredOrigin = origin) {
  let response = initialResponse
  let now = 4_000_000
  let session = 'owner-session'
  let mayModerate = true
  let aborts = 0
  const downloads: Parameters<NonNullable<WechatImageReadHost['downloadFile']>>[0][] = []
  const previews: { urls: string[], current: string, showmenu: boolean }[] = []
  const released: string[] = []
  const invalidated: string[] = []
  const cloud = cloudHost(() => response)
  const port = createWechatCommunityImageReader({
    origin: configuredOrigin,
    call: createWechatCloudRuntime('local-test', cloud.host).call,
    hasSession: (token, isReport) => token === session && (!isReport || mayModerate),
    invalidateSession: token => invalidated.push(token),
    now: () => now,
  }, {
    downloadFile(options) {
      downloads.push(options)
      return { abort: () => aborts++ }
    },
    previewImage({ urls, current, showmenu, success }) {
      previews.push({ urls, current, showmenu })
      success()
    },
    getFileSystemManager: () => ({ unlink: ({ filePath }) => released.push(filePath) }),
  })
  return {
    port,
    calls: cloud.calls,
    downloads,
    previews,
    released,
    invalidated,
    get aborts() { return aborts },
    read: (scope: ImageReadScope = publicScope) => port.download({ postId, imageId, variant: 'thumb', scope }),
    reply(next: unknown) { response = next },
    advance(ms: number) { now += ms },
    changeSession(token: string) { session = token },
    revokeRole() { mayModerate = false },
  }
}

test('游客和私有范围使用准确的读操作，图片凭证只作为下载请求头', async () => {
  const f = fixture()
  for (const [index, scope] of [publicScope, mine, report].entries()) {
    const file = f.read(scope)
    await setImmediate()
    assert.deepEqual(f.calls[index].data, {
      v: 1,
      op: 'community.imageGrant',
      input: { postId, imageIds: [imageId], variant: 'thumb', view: scope.view, ...(scope.view === 'report' ? { reportId: scope.reportId } : {}) },
      ...(scope.view === 'public' ? {} : { sessionToken: scope.sessionToken }),
    })
    const { url, header, success } = f.downloads[index]
    assert.equal(url, endpoint)
    assert.deepEqual(header, { Authorization: 'Bearer capability-1' })
    success({ statusCode: 200, tempFilePath: temp })
    assert.equal(await file.promise, temp)
    await f.port.preview({ paths: [temp], current: temp, scope })
    assert.deepEqual(f.previews[index], { urls: [temp], current: temp, showmenu: scope.view === 'public' })
    f.port.release(temp)
  }
  assert.deepEqual(f.released, [temp, temp, temp])
})

test('拒绝未经配置的源、异常授权地址、凭证和文件路径', async () => {
  const invalidGrants = [
    grant(endpoint.replace('https:', 'http:')),
    grant(endpoint.replace('images.example.test', 'images.example.test.other.test')),
    grant(endpoint.replace('images.example.test', 'images.example.test@other.test')),
    grant(endpoint.replace('images.example.test', 'images.example.test:444')),
    grant(endpoint.replace(imageId, 'image-1')),
    grant(endpoint.replace(imageId, '%69mage-2')),
    grant(endpoint.replace('/thumb', '/full')),
    grant(endpoint.replace('/thumb', '/../image-2/thumb')),
    grant(`${endpoint}?token=credential`),
    grant(`${endpoint}#fragment`),
    grant(`${endpoint}\n`),
    grant(endpoint, 'header\r\nInjection'),
    grant(endpoint, 'token', 92_500, 'image-other'),
    success({ token: 'token', expiresAtMs: 92_500, images: [{ imageId, url: endpoint }, { imageId, url: endpoint }] }),
  ]
  for (const value of invalidGrants) {
    const f = fixture(value)
    await assert.rejects(f.read().promise)
    assert.deepEqual(f.downloads, [])
  }
  const f = fixture(grant(), `${origin}/`)
  await assert.rejects(f.read().promise)
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.port.preview({ paths: ['https://images.example.test/remote.png'], current: 'https://images.example.test/remote.png', scope: publicScope }))

  const valid = fixture()
  const request = valid.read()
  await setImmediate()
  valid.downloads[0].success({ statusCode: 200, tempFilePath: 'http://tmp/../usr/other-user-file' })
  await assert.rejects(request.promise)
  assert.deepEqual(valid.released, [])
})

test('授权过期时重新签发，已删和下架的下载失败会回收响应文件且后续重试重新授权', async () => {
  const f = fixture(grant(endpoint, 'expired', 2_500))
  const file = f.read()
  f.reply(grant(endpoint, 'renewed'))
  await setImmediate()
  assert.equal(f.calls.length, 2)
  assert.equal(f.downloads[0].header.Authorization, 'Bearer renewed')
  f.downloads[0].success({ statusCode: 404, tempFilePath: temp })
  await assert.rejects(file.promise)
  assert.deepEqual(f.released, [temp])

  f.advance(95_000)
  f.reply(failure('NOT_FOUND'))
  await assert.rejects(f.read().promise)
  assert.equal(f.calls.length, 3)
  assert.equal(f.downloads.length, 1)
})

test('取消授权、下载和会话变化后，迟到结果不会交给界面', async () => {
  const f = fixture()
  const beforeGrant = f.read()
  beforeGrant.abort()
  await assert.rejects(beforeGrant.promise)
  assert.equal(f.downloads.length, 0)

  const transferring = f.read(mine)
  await setImmediate()
  transferring.abort()
  await assert.rejects(transferring.promise)
  assert.equal(f.aborts, 1)
  f.downloads[0].success({ statusCode: 200, tempFilePath: temp })
  assert.deepEqual(f.released, [temp])

  const switched = f.read(mine)
  await setImmediate()
  f.changeSession('different-account')
  f.downloads[1].success({ statusCode: 200, tempFilePath: temp })
  await assert.rejects(switched.promise)
  assert.deepEqual(f.released, [temp, temp])
  await assert.rejects(f.read(mine).promise)
  assert.equal(f.calls.length, 3)

  f.changeSession('owner-session')
  await assert.rejects(f.read({ ...report, reportId: 'other/report' }).promise)
  const revoked = f.read(report)
  f.revokeRole()
  await assert.rejects(revoked.promise)
  await assert.rejects(f.port.preview({ paths: [temp], current: temp, scope: report }))
  assert.equal(f.downloads.length, 2)
  assert.equal(f.previews.length, 0)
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

test('授权拒绝已注销会话，过时回包和游客失败不会注销当前会话', async () => {
  const f = fixture(failure('AUTH_REQUIRED'))
  await assert.rejects(f.read().promise)
  assert.deepEqual(f.invalidated, [])
  const stale = f.read(mine)
  f.changeSession('different-account')
  await assert.rejects(stale.promise)
  assert.deepEqual(f.invalidated, [])
  await assert.rejects(f.read({ ...mine, sessionToken: 'different-account' }).promise)
  assert.deepEqual(f.invalidated, ['different-account'])
  assert.deepEqual(f.downloads, [])
})
