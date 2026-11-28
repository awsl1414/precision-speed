import type { Buffer } from 'node:buffer'
import type { Channels, OutputInfo } from 'sharp'
import type { CommunityImageMime, CommunityImageVariant } from '../../../../shared/cloud/media.ts'
import type { SanitizedImage } from '../../../modules/community-media/index.ts'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import sharp from 'sharp'
import { MediaError, mediaLimits } from '../../../modules/community-media/index.ts'
import { inspectImageContainer } from './container.ts'

const maxInputPixels = 24_000_000
const maxInputEdge = 16_384
const processingBudgetMs = 20_000
const thumbnailShortEdge = 384
const thumbnailLongEdge = 1536

const imageMimes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const
type ImageFormat = keyof typeof imageMimes
type SanitizedMetadata = Omit<SanitizedImage, 'key'>
type OutputMime = SanitizedMetadata['mime']
type Dimensions = Pick<OutputInfo, 'width' | 'height'>
interface Raster extends Dimensions {
  bytes: Buffer
  channels: Channels
}
interface Variant {
  readonly bytes: Buffer
  readonly metadata: SanitizedMetadata
}
type Variants = Readonly<Record<CommunityImageVariant, Variant>>

export type MediaProcessingFailureReason
  = | 'invalid-size'
    | 'invalid-mime'
    | 'animated'
    | 'damaged'
    | 'decode-limit'
    | 'processing-failed'

export class MediaProcessingError extends MediaError {
  readonly reason: MediaProcessingFailureReason

  constructor(reason: MediaProcessingFailureReason) {
    super(reason === 'processing-failed' ? 'UNAVAILABLE' : 'MEDIA_INVALID')
    this.name = 'MediaProcessingError'
    this.reason = reason
  }
}

function remainingSeconds(deadline: number): number {
  const remainingMs = deadline - performance.now()
  if (remainingMs <= 0) {
    throw new MediaProcessingError('processing-failed')
  }
  return Math.ceil(remainingMs / 1000)
}

function decodeError(error: unknown, deadline: number): MediaProcessingError {
  const message = error instanceof Error ? error.message : ''
  if (performance.now() >= deadline || /timeout|timed out|out of memory|bad_alloc/i.test(message)) {
    return new MediaProcessingError('processing-failed')
  }
  if (/^Input image exceeds (?:pixel|channel) limit$/.test(message)) {
    return new MediaProcessingError('decode-limit')
  }
  return new MediaProcessingError('damaged')
}

async function decode(bytes: Buffer, format: ImageFormat, deadline: number): Promise<Raster> {
  const source = sharp(bytes, { failOn: 'warning', limitInputPixels: maxInputPixels, limitInputChannels: 4 })
  const metadata = await source.metadata().catch((error: unknown) => {
    throw decodeError(error, deadline)
  })
  if (metadata.format !== format) {
    throw new MediaProcessingError('invalid-mime')
  }
  if ((metadata.pages ?? 1) !== 1) {
    throw new MediaProcessingError('animated')
  }
  const { width, height } = metadata
  if (width < 1 || height < 1 || width > maxInputEdge || height > maxInputEdge || width * height > maxInputPixels) {
    throw new MediaProcessingError('decode-limit')
  }
  const image = source.autoOrient().toColourspace('srgb').raw().timeout({ seconds: remainingSeconds(deadline) })
  const { data, info } = await image.toBuffer({ resolveWithObject: true }).catch((error: unknown) => {
    throw decodeError(error, deadline)
  })
  remainingSeconds(deadline)
  return { bytes: data, width: info.width, height: info.height, channels: info.channels }
}

function scaleDimensions({ width, height }: Dimensions, scale: number): Dimensions {
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

async function encode(
  raster: Raster,
  mime: OutputMime,
  scale: number,
  deadline: number,
  quality?: number,
): Promise<Buffer> {
  const { bytes, width, height, channels } = raster
  let image = sharp(bytes, { raw: { width, height, channels }, limitInputPixels: maxInputPixels })
  if (scale < 1) {
    image = image.resize({ ...scaleDimensions(raster, scale), fit: 'fill', kernel: 'lanczos3' })
  }
  if (mime === 'image/jpeg') {
    image = image.jpeg({ quality: quality ?? 88, chromaSubsampling: '4:4:4' })
  }
  else if (quality === undefined) {
    image = image.png({ compressionLevel: 6, adaptiveFiltering: true })
  }
  else {
    image = image.png({ palette: true, colours: 256, quality, effort: 1, dither: 0 })
  }
  const result = await image.timeout({ seconds: remainingSeconds(deadline) }).toBuffer().catch(() => {
    throw new MediaProcessingError('processing-failed')
  })
  remainingSeconds(deadline)
  return result
}

async function encodeFull(raster: Raster, mime: OutputMime, deadline: number): Promise<Buffer> {
  const pngQualities = raster.channels === 4 ? [undefined] : [undefined, 90]
  const qualities = mime === 'image/jpeg' ? [92, 84, 76] : pngQualities
  for (const scale of [1, 0.85, 0.7, 0.55, 0.4, 0.3, 0.22]) {
    for (const quality of qualities) {
      const bytes = await encode(raster, mime, scale, deadline, quality)
      if (bytes.length <= mediaLimits.maxFullBytes) {
        return bytes
      }
    }
  }
  throw new MediaProcessingError('processing-failed')
}

function variant(bytes: Buffer, mime: OutputMime): Variant {
  return { bytes, metadata: { mime, sizeBytes: bytes.length, contentDigest: createHash('sha256').update(bytes).digest('hex') } }
}

export async function processCommunityImage(bytes: Buffer, declaredMime?: CommunityImageMime): Promise<Variants> {
  const deadline = performance.now() + processingBudgetMs
  if (bytes.length < 1 || bytes.length > mediaLimits.maxUploadBytes) {
    throw new MediaProcessingError('invalid-size')
  }
  const format = inspectImageContainer(bytes)
  if (format === 'invalid-mime' || format === 'animated' || format === 'damaged') {
    throw new MediaProcessingError(format)
  }
  if (declaredMime !== undefined && declaredMime !== imageMimes[format]) {
    throw new MediaProcessingError('invalid-mime')
  }
  const raster = await decode(bytes, format, deadline)
  const mime = format === 'png' || raster.channels === 4 ? 'image/png' : 'image/jpeg'
  const full = await encodeFull(raster, mime, deadline)
  const { width, height } = raster
  const thumbnailScale = Math.min(1, thumbnailShortEdge / Math.min(width, height), thumbnailLongEdge / Math.max(width, height))
  const thumb = thumbnailScale === 1 ? full : await encode(raster, mime, thumbnailScale, deadline)
  return { full: variant(full, mime), thumb: variant(thumb, mime) }
}
