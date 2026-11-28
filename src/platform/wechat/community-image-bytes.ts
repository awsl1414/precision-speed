import type { CommunityImageInspection } from '../../features/community-media/contracts.ts'

type Readable = Extract<CommunityImageInspection, { status: 'readable' }>
type ImageKind = Pick<Readable, 'format' | 'animated'>

const pngSignature = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
const heicBrands = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']

function hasTag(bytes: Uint8Array, offset: number, tag: string): boolean {
  for (let index = 0; index < tag.length; index++) {
    if (bytes[offset + index] !== tag.charCodeAt(index)) {
      return false
    }
  }
  return true
}

function jpegKind(bytes: Uint8Array, view: DataView): ImageKind | undefined {
  const end = bytes.length - 2
  if (bytes[end] !== 0xFF || bytes[end + 1] !== 0xD9) {
    return
  }
  let hasFrame = false
  for (let offset = 2; offset + 4 <= end;) {
    if (bytes[offset++] !== 0xFF) {
      return
    }
    while (bytes[offset] === 0xFF) {
      offset++
    }
    const marker = bytes[offset++]
    if (marker === 0x01) {
      continue
    }
    if (offset + 2 > end || marker < 0xC0 || (marker >= 0xD0 && marker <= 0xD9)) {
      return
    }
    const length = view.getUint16(offset)
    const next = offset + length
    if (length < 2 || next > end) {
      return
    }
    if (marker === 0xDA) {
      if (hasFrame && length >= 6 && next < end) {
        return { format: 'jpeg', animated: false }
      }
      return
    }
    if (marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      hasFrame = length >= 8 && length === 8 + bytes[offset + 7] * 3
    }
    offset = next
  }
}

function makeCrcTable() {
  const table: number[] = []
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++) {
      value = (value >>> 1) ^ (value & 1 ? 0xEDB88320 : 0)
    }
    table.push(value)
  }
  return table
}

const crcTable = makeCrcTable()

function pngCrc(bytes: Uint8Array, offset: number, end: number): number {
  let crc = 0xFFFFFFFF
  for (let index = offset; index < end; index++) {
    crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[index]) & 0xFF]
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}

function validZlibHeader(header: number): boolean {
  return (header & 0x0F00) === 0x0800 && (header >>> 12) <= 7 && (header & 0x20) === 0 && header % 31 === 0
}

function pngKind(bytes: Uint8Array, view: DataView): ImageKind | undefined {
  if (bytes.length < 33 || view.getUint32(8) !== 13 || !hasTag(bytes, 12, 'IHDR')
    || view.getUint32(16) === 0 || view.getUint32(20) === 0) {
    return
  }
  let animated = false
  let idatBytes = 0
  let zlibHeader = 0
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset)
    const type = offset + 4
    const data = offset + 8
    const crc = data + size
    const next = crc + 4
    if (next > bytes.length || view.getUint32(crc) !== pngCrc(bytes, type, crc)) {
      return
    }
    if (hasTag(bytes, type, 'IEND')) {
      if (size === 0 && next === bytes.length && idatBytes >= 6 && validZlibHeader(zlibHeader)) {
        return { format: 'png', animated }
      }
      return
    }
    if (hasTag(bytes, type, 'IDAT')) {
      for (let index = 0; index < size && idatBytes + index < 2; index++) {
        zlibHeader = (zlibHeader << 8) | bytes[data + index]
      }
      idatBytes += size
    }
    if (hasTag(bytes, type, 'acTL') || hasTag(bytes, type, 'fcTL') || hasTag(bytes, type, 'fdAT')) {
      animated = true
    }
    offset = next
  }
}

function webpKind(bytes: Uint8Array, view: DataView): ImageKind | undefined {
  if (view.getUint32(4, true) !== bytes.length - 8) {
    return
  }
  let animated = false
  let hasImage = false
  let offset = 12
  for (; offset + 8 <= bytes.length;) {
    const size = view.getUint32(offset + 4, true)
    const data = offset + 8
    const next = data + size + (size & 1)
    if (next > bytes.length) {
      return
    }
    if (hasTag(bytes, offset, 'VP8X')) {
      if (size !== 10) {
        return
      }
      animated ||= (bytes[data] & 0x02) !== 0
    }
    if (hasTag(bytes, offset, 'ANIM') || hasTag(bytes, offset, 'ANMF')) {
      animated = true
    }
    if (hasTag(bytes, offset, 'VP8 ')) {
      hasImage ||= size >= 10 && bytes[data + 3] === 0x9D && bytes[data + 4] === 0x01 && bytes[data + 5] === 0x2A
    }
    if (hasTag(bytes, offset, 'VP8L')) {
      hasImage ||= size >= 5 && bytes[data] === 0x2F
    }
    offset = next
  }
  if (offset === bytes.length && (hasImage || animated)) {
    return { format: 'webp', animated }
  }
}

function isHeic(bytes: Uint8Array, view: DataView): boolean {
  if (bytes.length < 16 || !hasTag(bytes, 4, 'ftyp')) {
    return false
  }
  const end = view.getUint32(0)
  if (end > bytes.length || end < 16) {
    return false
  }
  for (let offset = 8; offset + 4 <= end; offset += 4) {
    if (offset !== 12 && heicBrands.some(brand => hasTag(bytes, offset, brand))) {
      return true
    }
  }
  return false
}

export function inspectCommunityImageBytes(bytes: Uint8Array): ImageKind | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
    return jpegKind(bytes, view)
  }
  if (pngSignature.every((byte, index) => bytes[index] === byte)) {
    return pngKind(bytes, view)
  }
  if (hasTag(bytes, 0, 'RIFF') && hasTag(bytes, 8, 'WEBP')) {
    return webpKind(bytes, view)
  }
  return { format: isHeic(bytes, view) ? 'heic' : 'unsupported', animated: false }
}
