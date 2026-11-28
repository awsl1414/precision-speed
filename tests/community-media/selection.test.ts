import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 项目使用 Node 自带运行器验证固定输入。
import { test } from 'node:test'
import { COMMUNITY_MAX_IMAGE_BYTES, COMMUNITY_MAX_IMAGES } from '../../src/features/community-media/index.ts'
import { readable, setup } from './fixture.ts'

test('游客可混合选图，保留有效文件并按原位置反馈错误', async () => {
  const fixture = setup()
  const { draft, images, converted } = fixture
  assert.deepEqual(draft.getSnapshot(), { images: [], remaining: 9, uploadedCount: 0, status: 'idle' })
  images.set('exact', readable('jpeg', COMMUNITY_MAX_IMAGE_BYTES))
  images.set('oversized', readable('png', COMMUNITY_MAX_IMAGE_BYTES + 1))
  images.set('animation', readable('webp', 40, true))
  images.set('static', readable('webp'))
  images.set('foreign', readable('unsupported'))
  images.set('corrupt', { status: 'damaged' })
  images.set('empty', readable('jpeg', 0))
  images.set('phone.heic', readable('heic'))
  images.set('converted', readable('png', 630))
  converted.set('phone.heic', 'converted')
  images.set('broken.heic', readable('heic'))
  images.set('large.heic', readable('heic'))
  converted.set('large.heic', 'oversized')
  images.set('wrong.heic', readable('heic'))
  converted.set('wrong.heic', 'animation')

  const selection = await fixture.select('exact', 'oversized', 'animation', 'static', 'foreign', 'corrupt', 'empty', 'phone.heic', 'broken.heic', 'large.heic', 'wrong.heic')
  assert.deepEqual(selection, {
    status: 'added',
    addedCount: 3,
    issues: [
      { index: 1, reason: 'too-large' },
      { index: 2, reason: 'unsupported-format' },
      { index: 4, reason: 'unsupported-format' },
      { index: 5, reason: 'damaged' },
      { index: 6, reason: 'damaged' },
      { index: 8, reason: 'processing-failed' },
      { index: 9, reason: 'too-large' },
      { index: 10, reason: 'processing-failed' },
    ],
  })
  assert.deepEqual(draft.getSnapshot().images, [
    { localImageId: 'local-1', path: 'exact', sizeBytes: 20_000_000, mime: 'image/jpeg', status: 'local' },
    { localImageId: 'local-2', path: 'static', sizeBytes: 200_000, mime: 'image/webp', status: 'local' },
    { localImageId: 'local-3', path: 'converted', sizeBytes: 630, mime: 'image/png', status: 'local' },
  ])
  assert.equal(draft.getSnapshot().remaining, 6)
  assert.deepEqual(fixture.order, [])
})

test('取消、权限失败和并发选图保留原草稿，选择器只请求剩余张数', async () => {
  const fixture = setup()
  const { draft, chooseCalls, inspectCalls } = fixture
  const first = fixture.select('one', 'two', 'three')
  assert.equal(draft.getSnapshot().status, 'selecting')
  assert.deepEqual(await draft.select('camera'), { status: 'busy' })
  assert.deepEqual(await first, { status: 'added', addedCount: 3, issues: [] })
  const initial = draft.getSnapshot()
  fixture.setPick({ status: 'permission-denied' })
  assert.deepEqual(await draft.select('camera'), { status: 'permission-denied' })
  fixture.setPick({ status: 'cancelled' })
  assert.deepEqual(await draft.select('album'), { status: 'cancelled' })
  assert.deepEqual(draft.getSnapshot(), initial)
  assert.deepEqual(chooseCalls, [
    { source: 'album', count: COMMUNITY_MAX_IMAGES },
    { source: 'camera', count: 6 },
    { source: 'album', count: 6 },
  ])

  assert.deepEqual(await fixture.select('four', 'five', 'six', 'seven', 'eight', 'nine', 'excess'), {
    status: 'added',
    addedCount: 6,
    issues: [],
  })
  assert.equal(draft.getSnapshot().remaining, 0)
  assert.deepEqual(await draft.select('album'), { status: 'limit' })
  assert.equal(chooseCalls.length, 4)
  assert.equal(inspectCalls.includes('excess'), false)
})

test('设为首图保留其余相对顺序，移除首图后自动显示下一项', async () => {
  const { draft, select } = setup()
  await select('one', 'two', 'three', 'four')
  const paths = () => draft.getSnapshot().images.map(image => image.path)
  assert.equal(draft.moveToCover('local-3'), true)
  assert.deepEqual(paths(), ['three', 'one', 'two', 'four'])
  assert.equal(draft.moveToCover('local-3'), true)
  assert.equal(draft.moveToCover('absent'), false)
  assert.equal(draft.remove('absent'), false)
  assert.equal(draft.remove('local-3'), true)
  assert.deepEqual(paths(), ['one', 'two', 'four'])
  await select('replacement')
  assert.equal(draft.getSnapshot().images.at(-1)?.localImageId, 'local-5')
})
