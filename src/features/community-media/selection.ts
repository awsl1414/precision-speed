import type { CommunityImageInspection, CommunityImageReservation, CommunityImageSelectionFailure, CommunityMediaSource } from './contracts.ts'

export const COMMUNITY_MAX_IMAGES = 9
export const COMMUNITY_MAX_IMAGE_BYTES = 20_000_000

export type LocalImage = Omit<CommunityImageReservation, 'localImageId'> & { readonly path: string }

type InspectionResult = LocalImage | CommunityImageSelectionFailure

const mimeByFormat = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' } as const

function validate(inspection: CommunityImageInspection) {
  if (inspection.status !== 'readable') {
    return inspection.status
  }
  if (!Number.isInteger(inspection.sizeBytes) || inspection.sizeBytes < 1) {
    return 'damaged'
  }
  if (inspection.sizeBytes > COMMUNITY_MAX_IMAGE_BYTES) {
    return 'too-large'
  }
  if (inspection.animated || inspection.format === 'unsupported') {
    return 'unsupported-format'
  }
  return { format: inspection.format, sizeBytes: inspection.sizeBytes }
}

export async function prepareCommunityImage(media: CommunityMediaSource, path: string): Promise<InspectionResult> {
  try {
    if (!path) {
      return 'damaged'
    }
    const original = validate(await media.inspect(path))
    if (typeof original === 'string') {
      return original
    }
    if (original.format !== 'heic') {
      return { path, mime: mimeByFormat[original.format], sizeBytes: original.sizeBytes }
    }
    if (!media.convertHeic) {
      return 'unsupported-format'
    }
    const convertedPath = await media.convertHeic(path)
    if (!convertedPath) {
      return 'processing-failed'
    }
    const converted = validate(await media.inspect(convertedPath))
    if (converted === 'too-large') {
      return converted
    }
    if (typeof converted === 'string' || converted.format === 'heic') {
      return 'processing-failed'
    }
    return { path: convertedPath, mime: mimeByFormat[converted.format], sizeBytes: converted.sizeBytes }
  }
  catch {
    return 'processing-failed'
  }
}
