import type { MediaProcessingFailureReason } from '../index.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
// eslint-disable-next-line test/no-import-node-test -- 直接在云函数指定的 Node.js 版本运行原生依赖测试。
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import sharp from 'sharp'
import { MediaError, mediaLimits } from '../../../../modules/community-media/index.ts'
import { MediaProcessingError, processCommunityImage } from '../index.ts'
import { animatedPng, noise, pngChunk, pngWithChunk, screenshot, staticPngWithSize } from './fixtures.ts'

const red = { r: 255, g: 0, b: 0 }

function solid(width: number, height: number) {
  return sharp({ create: { width, height, channels: 3, background: red } })
}

function failure(reason: MediaProcessingFailureReason) {
  return (error: unknown) => {
    assert.ok(error instanceof MediaProcessingError)
    assert.ok(error instanceof MediaError)
    assert.equal(error.code, 'MEDIA_INVALID')
    assert.equal(error.retryable, false)
    assert.equal(error.reason, reason)
    assert.equal(error.cause, undefined)
    return true
  }
}

test('旋转和镜像后输出净化 JPEG，去掉 EXIF、GPS 和原始文件名', async () => {
  const pixels = Buffer.alloc(800 * 400 * 3)
  for (let row = 0; row < 400; row++) {
    pixels.fill(255, row * 800 * 3, (row * 800 + 400) * 3)
  }
  const original = await sharp(pixels, { raw: { width: 800, height: 400, channels: 3 } })
    .jpeg()
    .withExif({ IFD0: { ImageDescription: 'fixture-original.jpg' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '1/1 2/1 3/1' } })
    .withMetadata({ orientation: 7 })
    .toBuffer()
  const source = await sharp(original).metadata()
  assert.equal(source.orientation, 7)
  assert.ok(source.exif?.includes('fixture-original.jpg'))
  assert.ok(source.exif?.includes(Buffer.from([0x02, 0x00, 0x05, 0x00]))
    || source.exif?.includes(Buffer.from([0x00, 0x02, 0x00, 0x05])))

  const variants = await processCommunityImage(original, 'image/jpeg')
  for (const [name, { bytes, metadata }] of Object.entries(variants)) {
    assert.equal(metadata.mime, 'image/jpeg')
    assert.equal(metadata.sizeBytes, bytes.length)
    assert.equal(metadata.contentDigest, createHash('sha256').update(bytes).digest('hex'))
    assert.ok(!bytes.includes('fixture-original.jpg'))
    const { width, height, exif, icc, iptc, xmp, orientation } = await sharp(bytes).metadata()
    assert.deepEqual([width, height], name === 'full' ? [400, 800] : [384, 768])
    assert.deepEqual([exif, icc, iptc, xmp, orientation], [undefined, undefined, undefined, undefined, undefined])
    const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true })
    assert.ok(data[0] < 5)
    assert.ok(data[(info.height - 1) * info.width * info.channels] > 250)
  }
})

test('PNG、带透明度的静态 WebP 都保留透明度并清除 PNG 文本', async () => {
  const transparent = sharp({ create: { width: 600, height: 400, channels: 4, background: { ...red, alpha: 0.5 } } })
  const png = pngWithChunk(await transparent.clone().png().toBuffer(), pngChunk('tEXt', Buffer.from('Title\0fixture-original.png')))
  const webp = await transparent.webp({ lossless: true }).toBuffer()
  assert.ok(png.includes('fixture-original.png'))
  for (const original of [png, webp]) {
    const variants = await processCommunityImage(original)
    for (const { bytes, metadata } of Object.values(variants)) {
      assert.equal(metadata.mime, 'image/png')
      assert.ok(!bytes.includes('fixture-original.png'))
      const { data, info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true })
      assert.equal(info.channels, 4)
      assert.equal(data[3], 128)
    }
  }
  const opaqueWebp = await solid(20, 10).webp().toBuffer()
  assert.equal((await processCommunityImage(opaqueWebp, 'image/webp')).full.metadata.mime, 'image/jpeg')
})

test('长截图大图逐像素保留字形，缩略图保留方向和比例', async () => {
  const width = 480
  const height = 3600
  const pixels = screenshot(width, height)
  const original = await sharp(pixels, { raw: { width, height, channels: 3 } }).png().toBuffer()
  const { full, thumb } = await processCommunityImage(original)
  assert.equal(full.metadata.mime, 'image/png')
  assert.deepEqual(await sharp(full.bytes).raw().toBuffer(), pixels)
  const result = await sharp(thumb.bytes).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([result.info.width, result.info.height], [205, 1536])
  const pixel = (x: number, y: number) => result.data[(y * result.info.width + x) * result.info.channels]
  assert.ok(pixel(14, 15) < 20)
  assert.ok(pixel(30, 19) > 235)
})

test('拒绝未知格式、MIME 不匹配，以及 WebP 和 PNG 动画', async () => {
  const gif = await solid(2, 2).gif().toBuffer()
  const png = await solid(2, 2).png().toBuffer()
  const blue = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toBuffer()
  const frames = sharp([png, blue], { join: { animated: true } })
  const webp = await frames.webp({ delay: [100, 200], loop: 1, minSize: false }).toBuffer()
  assert.equal((await sharp(webp).metadata()).pages, 2)
  await assert.rejects(processCommunityImage(gif), failure('invalid-mime'))
  await assert.rejects(processCommunityImage(png, 'image/jpeg'), failure('invalid-mime'))
  await assert.rejects(processCommunityImage(webp), failure('animated'))
  await assert.rejects(processCommunityImage(animatedPng()), failure('animated'))
})

test('拒绝截断、尾部拼接、错误 CRC 和像素数据损坏', async () => {
  const jpeg = await solid(64, 64).jpeg({ progressive: true }).toBuffer()
  await processCommunityImage(jpeg)
  await assert.rejects(processCommunityImage(jpeg.subarray(0, -2)), failure('damaged'))
  await assert.rejects(processCommunityImage(Buffer.concat([jpeg, jpeg])), failure('damaged'))
  const scan = jpeg.indexOf(Buffer.from([0xFF, 0xDA]))
  const scanData = scan + 2 + jpeg.readUInt16BE(scan + 2)
  const truncatedScan = Buffer.concat([jpeg.subarray(0, scanData + 1), jpeg.subarray(-2)])
  await assert.rejects(processCommunityImage(truncatedScan), failure('damaged'))
  const png = await solid(8, 8).png().toBuffer()
  const corruptCRC = Buffer.from(png)
  corruptCRC[corruptCRC.length - 1] ^= 1
  await assert.rejects(processCommunityImage(corruptCRC), failure('damaged'))
  const idat = png.indexOf('IDAT') - 4
  const corruptPixels = Buffer.concat([png.subarray(0, idat), pngChunk('IDAT', deflateSync(Buffer.from([0]))), png.subarray(-12)])
  await assert.rejects(processCommunityImage(corruptPixels), failure('damaged'))
  const webp = await solid(8, 8).webp().toBuffer()
  await assert.rejects(processCommunityImage(webp.subarray(0, -1)), failure('damaged'))
})

test('拒绝超像素和超单边尺寸，保留上限以内的细长图', async () => {
  const tooManyPixels = await solid(6001, 4000).png().toBuffer()
  const tooTall = await solid(1, 16_385).png().toBuffer()
  await assert.rejects(processCommunityImage(tooManyPixels), failure('decode-limit'))
  await assert.rejects(processCommunityImage(tooTall), failure('decode-limit'))
  const atPixelLimit = await processCommunityImage(await solid(6000, 4000).png().toBuffer())
  assert.equal((await sharp(atPixelLimit.full.bytes).metadata()).width, 6000)
  const { full, thumb } = await processCommunityImage(await solid(1, 16_384).png().toBuffer())
  assert.equal((await sharp(full.bytes).metadata()).height, 16_384)
  const { width, height } = await sharp(thumb.bytes).metadata()
  assert.deepEqual([width, height], [1, 1536])
})

test('接受 20,000,000 字节的合法输入并拒绝大一个字节的输入', async () => {
  const png = await solid(1, 1).png().toBuffer()
  const atLimit = staticPngWithSize(png, mediaLimits.maxUploadBytes)
  assert.equal(atLimit.length, 20_000_000)
  const { full } = await processCommunityImage(atLimit)
  assert.ok(full.bytes.length < 256)
  await assert.rejects(processCommunityImage(Buffer.concat([atLimit, Buffer.alloc(1)])), failure('invalid-size'))
  await assert.rejects(processCommunityImage(Buffer.alloc(0)), failure('invalid-size'))
})

test('PNG 达到 5 MiB 时先减少颜色，仍超限时等比例缩小', async () => {
  for (const [width, height, keepResolution] of [[1600, 1500, true], [2600, 2400, false]] as const) {
    const original = await sharp(noise(width, height), { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer()
    assert.ok(original.length > mediaLimits.maxFullBytes && original.length < mediaLimits.maxUploadBytes)
    const { full } = await processCommunityImage(original)
    const result = await sharp(full.bytes).metadata()
    assert.ok(full.bytes.length <= 5 * 1024 * 1024)
    assert.equal(result.width === width, keepResolution)
    assert.ok(Math.abs(result.width * height - result.height * width) < Math.max(width, height))
  }
})

test('超出体积的透明 PNG 在缩小后仍保留透明通道', async () => {
  const raw = { width: 1600, height: 1100, channels: 4 } as const
  const pixels = noise(raw.width, raw.height, raw.channels)
  for (let offset = 3; offset < 64 * raw.width * raw.channels; offset += raw.channels) {
    pixels[offset] = 64
  }
  const original = await sharp(pixels, { raw }).png().toBuffer()
  assert.ok(original.length > mediaLimits.maxFullBytes)
  const { full } = await processCommunityImage(original)
  assert.ok(full.metadata.sizeBytes <= mediaLimits.maxFullBytes)
  const { data, info } = await sharp(full.bytes).raw().toBuffer({ resolveWithObject: true })
  assert.ok(info.width < raw.width)
  assert.equal(info.channels, 4)
  assert.equal(data[3], 64)
})

test('高熵 JPEG 先降低质量并保留原分辨率', async () => {
  const raw = { width: 2000, height: 1800, channels: 3 } as const
  const original = await sharp(noise(raw.width, raw.height), { raw })
    .jpeg({ quality: 100, chromaSubsampling: '4:4:4' })
    .toBuffer()
  const initial = await sharp(original).jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer()
  assert.ok(initial.length > mediaLimits.maxFullBytes)
  const { full } = await processCommunityImage(original, 'image/jpeg')
  assert.ok(full.metadata.sizeBytes <= mediaLimits.maxFullBytes)
  const { width, height } = await sharp(full.bytes).metadata()
  assert.deepEqual([width, height], [raw.width, raw.height])
})
