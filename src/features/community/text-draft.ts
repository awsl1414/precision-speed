import type { CommunityInputByOperation } from '../../../shared/cloud/community.ts'
import type { CommunityCategory } from './contracts.ts'

type PostInput = CommunityInputByOperation['community.submitPost']

export interface TextPostDraft {
  category: CommunityCategory | ''
  title: string
  body: string
}

export const textLimits = { title: 40, post: 1000, reply: 500 } as const

interface ValidationFailure {
  error: string
}

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('und', { granularity: 'grapheme' })
  : undefined

export function countCommunityText(text: string): number | undefined {
  if (!segmenter) {
    return /^[\x20-\x7E\u3400-\u4DBF\u4E00-\u9FFF\t\r\n]*$/.test(text) ? text.replace(/\r\n/g, '\n').length : undefined
  }
  let count = 0
  for (const _segment of segmenter.segment(text)) {
    count++
  }
  return count
}

/**
 * 字数提示：用实时计数说明已经写了多少（T29 C2 采信 §03A/§03B/§60 的计数器形态）。
 * 计数只覆盖上限，因此空内容和超长这两处没有可信的 1–N 区间时，要同时给出区间，
 * 否则「至少 1 字」这条下限信息会在计数器形态下丢失。
 */
export function formatTextLimitHint(text: string, limit: number): string {
  const bounds = `限 1–${limit} 字`
  const count = countCommunityText(text.trim())
  if (count === undefined) {
    return bounds
  }
  return count === 0 || count > limit ? `${count} / ${limit}，${bounds}` : `${count} / ${limit}`
}

function exceedsLimit(text: string, max: number): boolean {
  if (text.length <= max) {
    return false
  }
  if (segmenter) {
    let length = 0
    for (const _segment of segmenter.segment(text)) {
      if (++length > max) {
        return true
      }
    }
    return false
  }
  // 缺少字素分割能力的宿主只提前拒绝确定超长的常见中英文，复合字素由 V1 精确校验。
  return (text.match(/[\x20-\x7E\u3400-\u4DBF\u4E00-\u9FFF]/g)?.length ?? 0) > max
}

function validateText(value: string, label: string, max: number): { text: string } | ValidationFailure {
  const text = value.trim()
  if (!text || /[\uD800-\uDFFF]/u.test(text)) {
    return { error: `请输入有效的${label}。` }
  }
  if (exceedsLimit(text, max)) {
    return { error: `${label}须为 1–${max} 字。` }
  }
  return { text }
}

export function validatePostDraft(draftId: string, draft: TextPostDraft): { input: PostInput } | ValidationFailure {
  if (draft.category !== 'networkExperience' && draft.category !== 'broadbandPlan') {
    return { error: '请选择帖子分类。' }
  }
  const title = validateText(draft.title, '标题', textLimits.title)
  if ('error' in title) {
    return title
  }
  const body = validateText(draft.body, '正文', textLimits.post)
  if ('error' in body) {
    return body
  }
  return { input: { draftId, category: draft.category, title: title.text, body: body.text, imageIds: [], topics: [] } }
}

export function validateReplyDraft(postId: string, draft: string): { input: CommunityInputByOperation['community.createReply'] } | ValidationFailure {
  const body = validateText(draft, '回复', textLimits.reply)
  return 'error' in body ? body : { input: { postId, body: body.text } }
}
