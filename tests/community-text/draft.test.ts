import assert from 'node:assert/strict'

import { test } from 'node:test'
import { countCommunityText, formatTextLimitHint, textLimits, validatePostDraft, validateReplyDraft } from '../../src/features/community/text-draft.ts'

// 草稿校验与字数提示是纯前端规则：不含后端路径，因此与已退役的云写客户端分开维护。
const draft = { draftId: 'test-draft', category: 'networkExperience', title: '社区测速', body: '分享晚高峰体验', imageIds: [], topics: [] } as const

test('先校验分类、去除首尾空白，并校验中英文长度边界', () => {
  assert.deepEqual(validatePostDraft('draft', { ...draft, category: '' }), { error: '请选择帖子分类。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, title: '  ' }), { error: '请输入有效的标题。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, title: '题'.repeat(41) }), { error: '标题须为 1–40 字。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, body: 'a'.repeat(1001) }), { error: '正文须为 1–1000 字。' })
  assert.deepEqual(validateReplyDraft('post', '回'.repeat(501)), { error: '回复须为 1–500 字。' })
  assert.deepEqual(validatePostDraft('draft', { ...draft, title: '👩‍💻'.repeat(41) }), { error: '标题须为 1–40 字。' })
  assert.ok('input' in validatePostDraft('draft', { ...draft, title: '👩‍💻'.repeat(40) }))
  assert.deepEqual(validateReplyDraft('post', '  👩‍💻 '), { input: { postId: 'post', body: '👩‍💻' } })
  assert.deepEqual(validatePostDraft(draft.draftId, { ...draft, title: `  ${draft.title}\n` }), { input: draft })
})

test('字数提示用实时计数，并在空内容和超长时补回 1–N 的上下限', () => {
  assert.equal(formatTextLimitHint('', textLimits.title), '0 / 40，限 1–40 字')
  assert.equal(formatTextLimitHint('   ', textLimits.title), '0 / 40，限 1–40 字', '只有空白等同于没写')
  assert.equal(formatTextLimitHint('网络波动', textLimits.title), '4 / 40')
  assert.equal(formatTextLimitHint('题'.repeat(40), textLimits.title), '40 / 40')
  assert.equal(formatTextLimitHint('题'.repeat(41), textLimits.title), '41 / 40，限 1–40 字')
})

test('标题计数按可见字素计算，宿主缺少字素分割能力时不猜测复合字素', async ({ mock }) => {
  assert.equal(countCommunityText('网络e\u0301👩‍💻'), 4)
  mock.property(Intl, 'Segmenter', undefined)
  const moduleUrl = new URL('../../src/features/community/text-draft.ts?without-segmenter', import.meta.url)
  const fallback = await import(moduleUrl.href) as typeof import('../../src/features/community/text-draft.ts')
  assert.equal(fallback.countCommunityText('网速Wi-Fi'), 7)
  assert.equal(fallback.countCommunityText('网络e\u0301👩‍💻'), undefined)
  assert.equal(fallback.formatTextLimitHint('网速Wi-Fi', textLimits.title), '7 / 40')
  // 宿主缺少字素分割能力时只能给区间，不能猜计数。
  assert.equal(fallback.formatTextLimitHint('网络e\u0301👩‍💻', textLimits.title), '限 1–40 字')
})
