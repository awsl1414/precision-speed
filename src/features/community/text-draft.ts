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
