import { Buffer } from 'node:buffer'
import { crc32 } from 'node:zlib'

type ImageFormat = 'jpeg' | 'png' | 'webp'
type ContainerCheck = ImageFormat | 'invalid-mime' | 'animated' | 'damaged'

const pngSignature = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
const maxChunks = 16_384

function inspectPng(bytes: Buffer): ContainerCheck {
  let sawData = false
  let afterData = false
  let offset = pngSignature.length
  for (let index = 0; index < maxChunks && offset + 12 <= bytes.length; index++) {
    const length = bytes.readUInt32BE(offset)
    const start = offset + 8
    const end = start + length
    if (end + 4 > bytes.length || crc32(bytes.subarray(offset + 4, end)) !== bytes.readUInt32BE(end)) {
      return 'damaged'
    }
    const type = bytes.toString('latin1', offset + 4, start)
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(type) || (type === 'IHDR') !== (index === 0)) {
      return 'damaged'
    }
    switch (type) {
      case 'acTL':
      case 'fcTL':
      case 'fdAT':
        return 'animated'
      case 'IHDR':
        if (length !== 13) {
          return 'damaged'
        }
        break
      case 'IDAT':
        if (afterData) {
          return 'damaged'
        }
        sawData = true
        break
      case 'IEND':
        return sawData && length === 0 && end + 4 === bytes.length ? 'png' : 'damaged'
      case 'PLTE':
        if (sawData) {
          return 'damaged'
        }
        break
      default:
        if (type[0] <= 'Z') {
          return 'damaged'
        }
        afterData = sawData
    }
    offset = end + 4
  }
  return 'damaged'
}

function inspectWebp(bytes: Buffer): ContainerCheck {
  if (bytes.readUInt32LE(4) !== bytes.length - 8) {
    return 'damaged'
  }
  let sawImage = false
  let offset = 12
  for (let index = 0; index < maxChunks && offset + 8 <= bytes.length; index++) {
    const type = bytes.toString('latin1', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + length
    const next = end + (length % 2)
    if (next > bytes.length || (next !== end && bytes[end] !== 0)) {
      return 'damaged'
    }
    switch (type) {
      case 'VP8X':
        if (index !== 0 || length !== 10) {
          return 'damaged'
        }
        if (bytes[start] & 0x02) {
          return 'animated'
        }
        break
      case 'ANIM':
      case 'ANMF':
        return 'animated'
      case 'VP8 ':
      case 'VP8L':
        if (sawImage) {
          return 'damaged'
        }
        sawImage = true
        break
    }
    offset = next
  }
  return sawImage && offset === bytes.length ? 'webp' : 'damaged'
}

function inspectJpeg(bytes: Buffer): ContainerCheck {
  let inScan = false
  let sawScan = false
  let segments = 0
  let offset = 2
  while (offset < bytes.length && segments < maxChunks) {
    if (inScan) {
      offset = bytes.indexOf(0xFF, offset)
    }
    if (offset < 0 || bytes[offset] !== 0xFF) {
      return 'damaged'
    }
    do {
      offset++
    } while (bytes[offset] === 0xFF)
    const marker = bytes[offset++]
    if (inScan && (marker === 0 || (marker >= 0xD0 && marker <= 0xD7))) {
      continue
    }
    if (marker === 0xD9) {
      return sawScan && offset === bytes.length ? 'jpeg' : 'damaged'
    }
    if (offset + 2 > bytes.length || marker < 0xC0 || (marker >= 0xD0 && marker <= 0xD8)) {
      return 'damaged'
    }
    const length = bytes.readUInt16BE(offset)
    if (length < 2 || offset + length > bytes.length) {
      return 'damaged'
    }
    inScan = marker === 0xDA
    sawScan ||= inScan
    offset += length
    segments++
  }
  return 'damaged'
}

export function inspectImageContainer(bytes: Buffer): ContainerCheck {
  if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
    return inspectJpeg(bytes)
  }
  if (bytes.subarray(0, pngSignature.length).equals(pngSignature)) {
    return inspectPng(bytes)
  }
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    return inspectWebp(bytes)
  }
  return 'invalid-mime'
}
