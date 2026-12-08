export function isCommunityImageId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^\w-]/.test(value)
}

export function isCommunityImageIds(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 9
    && Array.from(value).every(isCommunityImageId) && new Set(value).size === value.length
}

export function hasCommunityImageCover(count: unknown, cover: unknown): boolean {
  if (count === 0) {
    return cover === undefined
  }
  return typeof count === 'number'
    && Number.isInteger(count) && count >= 1 && count <= 9 && isCommunityImageId(cover)
}
