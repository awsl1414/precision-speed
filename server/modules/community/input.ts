import type { CommunityCategory, CommunityMutation } from './contracts.ts'
import { isMediaId, isMediaImageIdList } from '../community-media/index.ts'
import { CommunityError } from './contracts.ts'

const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' })

export const dayMs = 24 * 60 * 60 * 1000

export function badField(field: string, reason = 'invalid'): never {
  throw new CommunityError('BAD_REQUEST', [{ field, reason }])
}

export function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    badField('input')
  }
  const prototype = Object.getPrototypeOf(input)
  if (prototype !== Object.prototype && prototype !== null) {
    badField('input')
  }
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) {
      badField(key, 'unknown')
    }
  }
  return input as Record<string, unknown>
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    badField(field)
  }
  return value
}

export function categoryField(value: unknown): CommunityCategory {
  if (value !== 'networkExperience' && value !== 'broadbandPlan') {
    badField('category')
  }
  return value
}

export function revisionField(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    badField('expectedRevision')
  }
  return value
}

function textField(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string' || /[\uD800-\uDFFF]/u.test(value)) {
    badField(field)
  }
  const text = value.trim().normalize('NFC')
  let length = 0
  for (const _segment of segmenter.segment(text)) {
    length += 1
    if (length > maxLength) {
      badField(field, 'length')
    }
  }
  if (length === 0) {
    badField(field, 'length')
  }
  return text
}

export function excerpt(body: string): string {
  let length = 0
  for (const { index } of segmenter.segment(body)) {
    if (length === 120) {
      return `${body.slice(0, index)}…`
    }
    length += 1
  }
  return body
}

export function postInput(input: unknown, imagesEnabled: boolean) {
  const value = fields(input, ['draftId', 'postId', 'expectedRevision', 'category', 'title', 'body', 'scoreEvidence', 'scoreReport', 'imageIds', 'topics', 'reuseConfirmedAttachment', 'retryUnchanged'])
  if (Object.hasOwn(value, 'scoreEvidence')) {
    badField('scoreEvidence', 'unsupported')
  }
  if (!Array.isArray(value.imageIds)) {
    badField('imageIds')
  }
  if (value.imageIds.length !== 0 && !imagesEnabled) {
    badField('imageIds', 'unsupported')
  }
  if (!isMediaImageIdList(value.imageIds)) {
    badField('imageIds', 'invalid')
  }
  for (const flag of ['reuseConfirmedAttachment', 'retryUnchanged'] as const) {
    if (Object.hasOwn(value, flag) && (value[flag] !== true || !Object.hasOwn(value, 'postId') || Object.hasOwn(value, 'scoreReport'))) {
      badField(flag)
    }
  }
  if (value.retryUnchanged && (value.reuseConfirmedAttachment || value.topics !== undefined)) {
    badField('retryUnchanged')
  }

  const draftId = identifier(value.draftId, 'draftId')
  if (value.imageIds.length && !isMediaId(draftId)) {
    badField('draftId')
  }
  const draft = {
    draftId,
    category: categoryField(value.category),
    title: textField(value.title, 'title', 40),
    body: textField(value.body, 'body', 1000),
  }
  const content = {
    imageIds: value.imageIds,
    topics: value.topics,
    reuseConfirmedAttachment: value.reuseConfirmedAttachment === true,
    retryUnchanged: value.retryUnchanged === true,
    ...(Object.hasOwn(value, 'scoreReport') ? { scoreReport: value.scoreReport } : {}),
  }
  if (!Object.hasOwn(value, 'postId') && !Object.hasOwn(value, 'expectedRevision')) {
    return { draft, ...content }
  }
  return {
    draft: {
      ...draft,
      postId: identifier(value.postId, 'postId'),
      expectedRevision: revisionField(value.expectedRevision),
    },
    ...content,
  }
}

export function replyInput(input: unknown) {
  const value = fields(input, ['postId', 'body'])
  return {
    postId: identifier(value.postId, 'postId'),
    body: textField(value.body, 'body', 500),
  }
}

export function mutationId(mutation: CommunityMutation, now: number): string {
  const requestId = identifier(mutation?.requestId, 'mutation.requestId')
  const startedAtMs = mutation.startedAtMs
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs < 0) {
    badField('mutation.startedAtMs')
  }
  if (startedAtMs <= now - 7 * dayMs || startedAtMs > now + 5 * 60 * 1000) {
    throw new CommunityError('REQUEST_EXPIRED')
  }
  return requestId
}
