import { Buffer } from 'node:buffer'
import { createCipheriv } from 'node:crypto'
import { crc32, deflateSync } from 'node:zlib'

export function pngChunk(type: string, data: Buffer = Buffer.alloc(0)): Buffer {
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length)
  chunk.write(type, 4, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

export function pngWithChunk(png: Buffer, chunk: Buffer): Buffer {
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)])
}

export function staticPngWithSize(png: Buffer, sizeBytes: number): Buffer {
  const chunks: Buffer[] = [png.subarray(0, -12)]
  const fillerSize = 256 * 1024
  const filler = pngChunk('npAd', Buffer.alloc(fillerSize - 12))
  let remaining = sizeBytes - png.length
  while (remaining >= fillerSize + 12) {
    chunks.push(filler)
    remaining -= fillerSize
  }
  chunks.push(pngChunk('npAd', Buffer.alloc(remaining - 12)), png.subarray(-12))
  return Buffer.concat(chunks)
}

export function animatedPng(): Buffer {
  const header = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0])
  const frame = Buffer.alloc(26)
  frame.writeUInt32BE(1, 4)
  frame.writeUInt32BE(1, 8)
  frame.writeUInt16BE(1, 20)
  frame.writeUInt16BE(10, 22)
  const nextFrame = Buffer.from(frame)
  nextFrame.writeUInt32BE(1)
  const red = deflateSync(Buffer.from([0, 255, 0, 0, 255]))
  const blue = deflateSync(Buffer.from([0, 0, 0, 255, 255]))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', header),
    pngChunk('acTL', Buffer.from([0, 0, 0, 2, 0, 0, 0, 0])),
    pngChunk('fcTL', frame),
    pngChunk('IDAT', red),
    pngChunk('fcTL', nextFrame),
    pngChunk('fdAT', Buffer.concat([Buffer.from([0, 0, 0, 2]), blue])),
    pngChunk('IEND'),
  ])
}

export function noise(width: number, height: number, channels = 3): Buffer {
  return createCipheriv('aes-256-ctr', Buffer.alloc(32), Buffer.alloc(16)).update(Buffer.alloc(width * height * channels))
}

export function screenshot(width: number, height: number): Buffer {
  const pixels = Buffer.alloc(width * height * 3, 255)
  const glyphs = [
    ['111', '100', '111', '001', '111'],
    ['111', '100', '111', '100', '100'],
    ['111', '100', '110', '100', '111'],
    ['110', '101', '101', '101', '110'],
  ]
  for (let y = 32; y + 40 < height; y += 200) {
    for (const [letter, glyph] of glyphs.entries()) {
      for (const [row, line] of glyph.entries()) {
        for (const [column, bit] of [...line].entries()) {
          if (bit === '1') {
            const left = 24 + (letter * 4 + column) * 8
            for (let top = y + row * 8; top < y + (row + 1) * 8; top++) {
              pixels.fill(0, (top * width + left) * 3, (top * width + left + 8) * 3)
            }
          }
        }
      }
    }
  }
  return pixels
}
