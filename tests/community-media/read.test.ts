import type { CommunityImageReadPort, ImageSource, ImageTile } from '../../src/features/community-media/read.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目使用 Node 自带运行器验证固定输入。
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createCommunityImageGroup } from '../../src/features/community-media/read.ts'

const a = 'image-a'
const b = 'image-b'
const c = 'image-c'
const post: ImageSource = { postId: 'post', revision: 1, imageIds: [a, b, c], scope: { view: 'public' } }

function fixture() {
  interface Request {
    input: Parameters<CommunityImageReadPort['download']>[0]
    succeed: (path: string) => void
    fail: () => void
    aborted: boolean
  }
  const requests: Request[] = []
  const opened: Parameters<CommunityImageReadPort['preview']>[0][] = []
  const released: string[] = []
  let view: readonly ImageTile[] = []
  const group = createCommunityImageGroup({
    download(input) {
      const request = { input, aborted: false } as Request
      const promise = new Promise<string>((resolve, reject) => {
        request.succeed = resolve
        request.fail = () => reject(new Error('fixture-failure'))
      })
      requests.push(request)
      return { promise, abort: () => request.aborted = true }
    },
    async preview(input) { opened.push(input) },
    release: path => released.push(path),
  }, tiles => view = tiles)
  return {
    group,
    requests,
    opened,
    released,
    get view() {
      return view
    },
  }
}

test('按原顺序保留缩略图，单图失败只重试该图，从点中项打开已下载大图', async () => {
  const f = fixture()
  f.group.setSource(post)
  f.requests[2].fail()
  f.requests[1].succeed('thumb-b')
  f.requests[0].succeed('thumb-a')
  await setImmediate()
  assert.deepEqual(f.view.map(tile => [tile.imageId, tile.status, tile.path]), [
    [a, 'ready', 'thumb-a'],
    [b, 'ready', 'thumb-b'],
    [c, 'failed', undefined],
  ])
  await f.group.open(c)
  assert.deepEqual(f.requests.slice(3).map(({ input }) => [input.imageId, input.variant]), [[c, 'thumb']])
  f.requests[3].fail()
  await setImmediate()

  const opening = f.group.open(b)
  assert.deepEqual(f.requests.slice(4).map(({ input }) => [input.imageId, input.variant]), [[a, 'full'], [b, 'full']])
  f.requests[5].succeed('full-b')
  f.requests[4].succeed('full-a')
  await opening
  assert.deepEqual(f.opened, [{ paths: ['full-a', 'full-b'], current: 'full-b', scope: post.scope }])
  const savedView = f.view
  assert.equal(f.group.hide(), true)
  assert.equal(f.group.show(), true)
  assert.deepEqual(f.view, savedView)
  assert.deepEqual(f.released.sort(), ['full-a', 'full-b'])
  f.group.leave()
  assert.deepEqual(f.released.sort(), ['full-a', 'full-b', 'thumb-a', 'thumb-b'])
})

test('大图失败可独立重试，保留其余已下载的预览项和顺序', async () => {
  const f = fixture()
  const scope = { view: 'report', sessionToken: 'maintainer', reportId: 'report' } as const
  f.group.setSource({ ...post, scope })
  f.requests[0].succeed('thumb-a')
  f.requests[1].succeed('thumb-b')
  f.requests[2].succeed('thumb-c')
  await setImmediate()

  const opening = f.group.open(b)
  f.requests[3].succeed('full-a')
  f.requests[4].fail()
  f.requests[5].succeed('full-c')
  await opening
  assert.equal(f.view[1].previewStatus, 'failed')
  assert.equal(f.view[1].path, 'thumb-b')
  assert.deepEqual(f.opened, [])
  const retry = f.group.open(b)
  assert.deepEqual(f.requests.slice(6).map(({ input }) => [input.imageId, input.variant, input.scope]), [[b, 'full', scope]])
  f.requests[6].succeed('full-b')
  await retry
  assert.deepEqual(f.opened, [{ paths: ['full-a', 'full-b', 'full-c'], current: 'full-b', scope }])
})

test('列表覆盖、隐页与私有范围变化中止旧任务并回收迟到文件', async () => {
  const f = fixture()
  f.group.setSource({ ...post, imageIds: [a] })
  assert.deepEqual(f.requests.map(request => request.input.imageId), [a])
  f.group.setSource({ ...post, revision: 2, imageIds: [a] })
  f.requests[0].succeed('old-cover')
  f.requests[1].succeed('cover')
  await setImmediate()
  assert.equal(f.requests[0].aborted, true)
  assert.equal(f.view[0].path, 'cover')
  assert.deepEqual(f.released, ['old-cover'])
  assert.equal(f.group.hide(), false)
  assert.deepEqual(f.released, ['old-cover', 'cover'])
  assert.equal(f.group.show(), false)
  f.group.setSource({ ...post, imageIds: [a], scope: { view: 'mine', sessionToken: 'first' } })
  f.group.setSource({ ...post, imageIds: [a], scope: { view: 'mine', sessionToken: 'second' } })
  f.requests[2].succeed('hidden-cover')
  f.requests[3].succeed('old-private')
  f.requests[4].succeed('new-private')
  await setImmediate()
  assert.deepEqual(f.requests.map(request => request.aborted), [true, false, true, true, false])
  assert.equal(f.view[0].path, 'new-private')
  assert.deepEqual(f.released, ['old-cover', 'cover', 'hidden-cover', 'old-private'])

  f.group.failedToRender({ imageId: a, path: 'old-private' })
  assert.equal(f.view[0].path, 'new-private')
  f.group.failedToRender({ imageId: a, path: 'new-private' })
  assert.equal(f.view[0].status, 'failed')
  f.group.leave()
  assert.deepEqual(f.view, [])
  assert.deepEqual(f.released, ['old-cover', 'cover', 'hidden-cover', 'old-private', 'new-private'])
})
