import type { CommunityImageInspection, CommunityMediaPick, CommunityMediaSource } from '../../features/community-media/contracts.ts'
import { COMMUNITY_MAX_IMAGE_BYTES, COMMUNITY_MAX_IMAGES } from '../../features/community-media/selection.ts'
import { inspectCommunityImageBytes } from './community-image-bytes.ts'

interface HostError { readonly errMsg?: string }
interface Callbacks<T> { success: (result: T) => void, fail: (error: HostError) => void }
interface Dimensions { readonly width: number, readonly height: number }
type CanvasImage = Pick<WechatMiniprogram.Image, 'width' | 'height' | 'onload' | 'onerror' | 'src'>
interface FileStats { size: number, isFile: () => boolean }
interface StatResult { stats: FileStats | unknown[] }

export interface WechatCommunityMediaSourceHost {
  chooseMedia?: (options: Callbacks<{ tempFiles: readonly { tempFilePath: string }[] }> & {
    count: number
    mediaType: ['image']
    sourceType: ['album' | 'camera']
    sizeType: ['original']
  }) => void
  getFileSystemManager?: () => {
    stat?: (options: Callbacks<StatResult> & { path: string }) => void
    readFile?: (options: Callbacks<{ data: string | ArrayBuffer }> & { filePath: string }) => void
  }
  getImageInfo?: (options: Callbacks<Dimensions> & { src: string }) => void
  createOffscreenCanvas?: (options: { type: '2d', width: number, height: number }) => { createImage: () => CanvasImage }
}

export function isWechatLocalMediaPath(path: unknown): path is string {
  return typeof path === 'string' && /^(?:wxfile:\/\/|http:\/\/(?:tmp|usr)\/)[^\s\\?#]+$/.test(path) && path.trim() === path
}

function fromCallbacks<T>(call: (callbacks: Callbacks<T>) => void): Promise<T> {
  return new Promise((resolve, reject) => call({ success: resolve, fail: reject }))
}

function hostMessage(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'errMsg' in error && typeof error.errMsg === 'string') {
    return error.errMsg.toLowerCase()
  }
  return error instanceof Error ? error.message.toLowerCase() : ''
}

function chooseFailure(error: unknown): CommunityMediaPick {
  const message = hostMessage(error)
  if (/auth(?:ori[sz]ation)? (?:deny|denied)|authorize no response|permission|privacy|scope\.camera|system deny|access denied|拒绝/.test(message)) {
    return { status: 'permission-denied' }
  }
  return { status: /cancel/.test(message) ? 'cancelled' : 'selection-failed' }
}

function dimensionsValid({ width, height }: Dimensions): boolean {
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(height) && height > 0
}

async function readWebpWithCanvas(host: WechatCommunityMediaSourceHost, path: string): Promise<boolean> {
  const canvas = host.createOffscreenCanvas?.({ type: '2d', width: 1, height: 1 })
  if (!canvas) {
    throw new Error('缺少微信 WebP 解码能力')
  }
  const image = canvas.createImage()
  return new Promise((resolve) => {
    image.onload = () => resolve(dimensionsValid(image))
    image.onerror = () => resolve(false)
    image.src = path
  })
}

async function decodeImage(host: WechatCommunityMediaSourceHost, path: string, format: 'jpeg' | 'png' | 'webp'): Promise<boolean> {
  if (!host.getImageInfo) {
    throw new Error('缺少微信图片检查能力')
  }
  const info = await fromCallbacks<Dimensions>((callbacks) => {
    host.getImageInfo!({ src: path, ...callbacks })
  }).catch((error: unknown) => {
    if (/privacy|permission|auth deny/.test(hostMessage(error)) || error instanceof Error) {
      throw error
    }
  })
  if (info && dimensionsValid(info)) {
    return true
  }
  // WebView 中 getImageInfo 可能拒绝合法 WebP，离屏 Image 仍能读取同一文件。
  return format === 'webp' && readWebpWithCanvas(host, path)
}

export function createWechatCommunityMediaSource(
  host: WechatCommunityMediaSourceHost | undefined = typeof wx === 'undefined' ? undefined : wx,
): CommunityMediaSource {
  return {
    async choose(source, count) {
      if (!host?.chooseMedia || (source !== 'album' && source !== 'camera')
        || !Number.isInteger(count) || count < 1 || count > COMMUNITY_MAX_IMAGES) {
        return { status: 'selection-failed' }
      }
      try {
        const { tempFiles } = await fromCallbacks<{ tempFiles: readonly { tempFilePath: string }[] }>(callbacks => host.chooseMedia!({
          count,
          mediaType: ['image'],
          sourceType: [source],
          sizeType: ['original'],
          ...callbacks,
        }))
        if (!Array.isArray(tempFiles) || tempFiles.length === 0) {
          return { status: 'selection-failed' }
        }
        return { status: 'selected', paths: tempFiles.slice(0, count).map(file => isWechatLocalMediaPath(file?.tempFilePath) ? file.tempFilePath : '') }
      }
      catch (error) {
        return chooseFailure(error)
      }
    },
    async inspect(path): Promise<CommunityImageInspection> {
      if (!isWechatLocalMediaPath(path)) {
        return { status: 'damaged' }
      }
      try {
        const files = host?.getFileSystemManager?.()
        if (!host || !files?.stat || !files.readFile) {
          return { status: 'processing-failed' }
        }
        const { stats } = await fromCallbacks<StatResult>(callbacks => files.stat!({ path, ...callbacks }))
        if (!stats || Array.isArray(stats) || typeof stats.isFile !== 'function') {
          return { status: 'processing-failed' }
        }
        const sizeBytes = stats.size
        if (!stats.isFile() || !Number.isSafeInteger(sizeBytes) || sizeBytes < 1) {
          return { status: 'damaged' }
        }
        if (sizeBytes > COMMUNITY_MAX_IMAGE_BYTES) {
          // 草稿按实测字节判定超限，此处无需为超限图片分配读取缓冲区。
          return { status: 'readable', sizeBytes, format: 'unsupported', animated: false }
        }
        const { data } = await fromCallbacks<{ data: string | ArrayBuffer }>(callbacks => files.readFile!({ filePath: path, ...callbacks }))
        // 开发者工具通过不同的全局对象返回 ArrayBuffer，instanceof 无法识别该结果。
        if (typeof data === 'string' || Object.prototype.toString.call(data) !== '[object ArrayBuffer]' || data.byteLength !== sizeBytes) {
          return { status: 'damaged' }
        }
        const kind = inspectCommunityImageBytes(new Uint8Array(data))
        if (!kind) {
          return { status: 'damaged' }
        }
        const { format, animated } = kind
        if (!animated && format !== 'unsupported' && format !== 'heic' && !(await decodeImage(host, path, format))) {
          return { status: 'damaged' }
        }
        return { status: 'readable', sizeBytes, format, animated }
      }
      catch (error) {
        return { status: /no such file|not found|not exist|enoent/.test(hostMessage(error)) ? 'damaged' : 'processing-failed' }
      }
    },
  }
}
