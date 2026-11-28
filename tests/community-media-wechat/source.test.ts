import type { WechatCommunityMediaSourceHost } from '../../src/platform/wechat/community-media.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
// eslint-disable-next-line test/no-import-node-test -- 项目使用 Node 自带运行器验证固定输入。
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { crc32 } from 'node:zlib'
import { COMMUNITY_MAX_IMAGE_BYTES, createCommunityMediaDraft } from '../../src/features/community-media/index.ts'
import { createWechatCommunityMediaSource, createWechatCommunityMediaStorage } from '../../src/platform/wechat/community-media.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64')
const webp = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=', 'base64')
const jpeg = Buffer.from('/9j//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAQABAwESAAISAAMSAP/aAAwDAQACEQMRAD8AixJjfx//2Q==', 'base64')

function pngChunk(name: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write(name, 4)
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function extendWebp(name: string, data: Buffer) {
  const chunk = Buffer.alloc(8 + data.length + (data.length & 1))
  chunk.write(name)
  chunk.writeUInt32LE(data.length, 4)
  data.copy(chunk, 8)
  const bytes = Buffer.concat([webp.subarray(0, 12), chunk, webp.subarray(12)])
  bytes.writeUInt32LE(bytes.length - 8, 4)
  return bytes
}

test('选图只给微信允许的来源和原图数量，首个终态决定结果', async () => {
  const calls: Parameters<NonNullable<WechatCommunityMediaSourceHost['chooseMedia']>>[0][] = []
  const source = createWechatCommunityMediaSource({
    chooseMedia(options) {
      calls.push(options)
    },
  })
  const selected = source.choose('album', 2)
  const [{ fail, success, ...options }] = calls
  assert.deepEqual(options, { count: 2, mediaType: ['image'], sourceType: ['album'], sizeType: ['original'] })
  success({ tempFiles: [
    { tempFilePath: 'wxfile://tmp_first.jpeg' },
    { tempFilePath: 'https://outside.invalid/photo.png' },
    { tempFilePath: 'http://tmp/excess' },
  ] })
  fail({ errMsg: 'chooseMedia:fail cancel' })
  assert.deepEqual(await selected, { status: 'selected', paths: ['wxfile://tmp_first.jpeg', ''] })

  const cancelled = source.choose('camera', 1)
  assert.deepEqual(calls[1].sourceType, ['camera'])
  calls[1].fail({ errMsg: 'chooseMedia:fail cancel' })
  calls[1].success({ tempFiles: [{ tempFilePath: 'http://tmp/late' }] })
  assert.deepEqual(await cancelled, { status: 'cancelled' })

  const denied = source.choose('camera', 1)
  calls[2].fail({ errMsg: 'chooseMedia:fail auth deny' })
  assert.deepEqual(await denied, { status: 'permission-denied' })
  assert.deepEqual(await source.choose('album', 10), { status: 'selection-failed' })
  assert.equal(calls.length, 3)
})

test('草稿根据本机字节和微信检查保留静态图，并分别反馈失败原因', async () => {
  const apng = Buffer.concat([png.subarray(0, 33), pngChunk('acTL', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0])), png.subarray(33)])
  const animatedWebp = extendWebp('VP8X', Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0, 0]))
  const webpWithOddChunk = extendWebp('JUNK', Buffer.from([1]))
  const corruptPng = Buffer.from(png)
  corruptPng[50] ^= 0x01
  const heic = Buffer.from('00000018667479706d696631000000006d69663168656963', 'hex')
  const files = new Map([
    ['wxfile://tmp_real.jpg', png],
    ['wxfile://tmp_webp', webp],
    ['wxfile://tmp_webp_aligned', webpWithOddChunk],
    ['wxfile://tmp_apng', apng],
    ['wxfile://tmp_webp_animation', animatedWebp],
    ['wxfile://tmp_gif', Buffer.from('GIF89a')],
    ['wxfile://tmp_heic', heic],
    ['wxfile://tmp_corrupt', corruptPng],
    ['wxfile://tmp_decode_failure', jpeg],
  ])
  const reads: string[] = []
  const decodes: string[] = []
  const canvasPaths: string[] = []
  let currentPaths = [...files.keys()]
  let id = 0
  const source = createWechatCommunityMediaSource({
    chooseMedia: options => options.success({ tempFiles: currentPaths.map(tempFilePath => ({ tempFilePath })) }),
    getFileSystemManager: () => ({
      stat({ path, success, fail }) {
        if (path.endsWith('_missing')) {
          fail({ errMsg: 'no such file or directory' })
        }
        else if (path.endsWith('_permission')) {
          fail({ errMsg: 'permission denied' })
        }
        else {
          const size = path.endsWith('_large') ? COMMUNITY_MAX_IMAGE_BYTES + 1 : files.get(path)?.length ?? 0
          success({ stats: { size, isFile: () => true } })
        }
      },
      readFile({ filePath, success }) {
        reads.push(filePath)
        const bytes = files.get(filePath)
        success({ data: runInNewContext('new Uint8Array(bytes).buffer', { bytes: [...bytes!] }) })
      },
    }),
    getImageInfo({ src, success, fail }) {
      decodes.push(src)
      if (src.includes('webp') || src.endsWith('_failure')) {
        fail({ errMsg: 'getImageInfo:fail invalid' })
      }
      else {
        success({ height: 1, width: 1 })
      }
    },
    createOffscreenCanvas: () => ({
      createImage() {
        let src = ''
        return {
          height: 1,
          width: 1,
          onload() {},
          onerror() {},
          get src() {
            return src
          },
          set src(path: string) {
            src = path
            canvasPaths.push(path)
            this.onload()
            this.onerror()
          },
        }
      },
    }),
  })
  const draft = createCommunityMediaDraft({
    draftId: 'test-draft',
    media: source,
    storage: createWechatCommunityMediaStorage(),
    now: () => 0,
    createLocalImageId: () => String(++id),
    currentCredential: () => null,
  })
  assert.deepEqual(await draft.select('album'), { status: 'added', addedCount: 3, issues: [
    { index: 3, reason: 'unsupported-format' },
    { index: 4, reason: 'unsupported-format' },
    { index: 5, reason: 'unsupported-format' },
    { index: 6, reason: 'unsupported-format' },
    { index: 7, reason: 'damaged' },
    { index: 8, reason: 'damaged' },
  ] })
  assert.deepEqual(decodes, ['wxfile://tmp_real.jpg', 'wxfile://tmp_webp', 'wxfile://tmp_webp_aligned', 'wxfile://tmp_decode_failure'])
  assert.deepEqual(canvasPaths, ['wxfile://tmp_webp', 'wxfile://tmp_webp_aligned'])
  assert.deepEqual(draft.getSnapshot().images.map(image => [image.mime, image.sizeBytes]), [
    ['image/png', png.length],
    ['image/webp', webp.length],
    ['image/webp', webpWithOddChunk.length],
  ])

  const snapshot = draft.getSnapshot()
  currentPaths = ['wxfile://tmp_large', 'wxfile://tmp_missing', 'wxfile://tmp_permission']
  assert.deepEqual(await draft.select('album'), { status: 'added', addedCount: 0, issues: [
    { index: 0, reason: 'too-large' },
    { index: 1, reason: 'damaged' },
    { index: 2, reason: 'processing-failed' },
  ] })
  assert.deepEqual(draft.getSnapshot(), snapshot)
  assert.deepEqual(reads, [...files.keys()])
})

test('20 MB 边界按 stat 及读取字节验证，短读及外部路径不进入解码', async () => {
  const exact = new Uint8Array(COMMUNITY_MAX_IMAGE_BYTES)
  exact.set(jpeg.subarray(0, 2))
  const endOfPadding = exact.length - jpeg.length + 2
  for (let offset = 2; offset < endOfPadding;) {
    const segmentSize = Math.min(65537, endOfPadding - offset)
    const length = segmentSize - 2
    exact.set([0xFF, 0xFE, length >>> 8, length & 0xFF], offset)
    offset += segmentSize
  }
  exact.set(jpeg.subarray(2), endOfPadding)
  const reads: string[] = []
  const source = createWechatCommunityMediaSource({
    getFileSystemManager: () => ({
      stat: ({ success }) => success({ stats: { size: COMMUNITY_MAX_IMAGE_BYTES, isFile: () => true } }),
      readFile({ filePath, success }) {
        reads.push(filePath)
        success({ data: filePath.endsWith('exact') ? exact.buffer : new ArrayBuffer(6) })
      },
    }),
    getImageInfo: options => options.success({ width: 1, height: 1 }),
  })
  assert.deepEqual(await source.inspect('http://tmp/exact'), { status: 'readable', format: 'jpeg', animated: false, sizeBytes: COMMUNITY_MAX_IMAGE_BYTES })
  assert.deepEqual(await source.inspect('http://tmp/short'), { status: 'damaged' })
  assert.deepEqual(await source.inspect('http://tmp@outside.invalid/photo'), { status: 'damaged' })
  assert.deepEqual(reads, ['http://tmp/exact', 'http://tmp/short'])
})
