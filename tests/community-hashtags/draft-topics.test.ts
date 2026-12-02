import type { DraftTopics } from '../../src/features/community-hashtags/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与仓库的纯规则测试共用 Node 原生运行器。
import { test } from 'node:test'
import {
  addDraftTopic,
  maxDraftTopics,
  prefillDraftTopic,
  removeDraftTopic,
  setPrimaryDraftTopic,
  toTopicSubmissions,
} from '../../src/features/community-hashtags/index.ts'

test('0–5 项按选择顺序保存，以规范名和话题 ID 去重', () => {
  const empty: DraftTopics = []
  const first = addDraftTopic(empty, { name: '# Cafe\u0301　测速' })
  assert.equal(first.status, 'selected')
  const second = addDraftTopic(first.topics, { topicId: 'fiber', name: '光纤套餐' })
  const sameName = addDraftTopic(second.topics, { topicId: 'cafe', name: 'CAFÉ 测速' })
  const sameId = addDraftTopic(second.topics, { topicId: 'fiber', name: '其他展示名称' })
  for (const result of [sameName, sameId]) {
    assert.equal(result.status, 'duplicate')
    assert.equal(result.topics, second.topics)
  }
  assert.deepEqual(toTopicSubmissions(empty), [])
  assert.deepEqual(toTopicSubmissions(second.topics), [{ name: 'Café 测速' }, { topicId: 'fiber' }])
  for (const [input, reason] of [[{ name: '中' }, 'length'], [{ name: '合格', topicId: '' }, 'topicId']] as const) {
    assert.deepEqual(addDraftTopic(second.topics, input), { status: 'invalid', topics: second.topics, reason })
  }
})

test('主话题调整保持相对顺序，上限不丢项，移除后开放一个位置', () => {
  const order = ['甲网', '乙网', '丙网', '丁网', '戊网']
  const topics = order.reduce<DraftTopics>((draft, name) => addDraftTopic(draft, { name }).topics, [])
  assert.equal(topics.length, maxDraftTopics)
  assert.deepEqual(topics.map(topic => topic.displayName), order)
  assert.deepEqual(addDraftTopic(topics, { name: '甲网' }), { status: 'duplicate', topics })
  assert.deepEqual(addDraftTopic(topics, { name: '己网' }), { status: 'limit', topics })
  const reordered = setPrimaryDraftTopic(topics, 2)
  assert.deepEqual(reordered.map(topic => topic.displayName), ['丙网', '甲网', '乙网', '丁网', '戊网'])
  const remaining = removeDraftTopic(reordered, 0)
  assert.deepEqual(remaining.map(topic => topic.displayName), ['甲网', '乙网', '丁网', '戊网'])
  assert.equal(addDraftTopic(remaining, { name: '己网' }).status, 'selected')
  assert.equal(removeDraftTopic(topics, -1), topics)
  assert.equal(setPrimaryDraftTopic(topics, 0), topics)
  assert.equal(setPrimaryDraftTopic(topics, 9), topics)
})

test('话题页预填已知 ID 为主话题，空话题页无需公开帖子', () => {
  const origin = { topicId: 'shared', name: 'Wi-Fi 体验' }
  const prefilled = prefillDraftTopic([], origin)
  assert.equal(prefilled.status, 'selected')
  const first = addDraftTopic([], { name: '上下行' })
  const second = addDraftTopic(first.topics, { name: 'WI-FI 体验' })
  const restored: DraftTopics = JSON.parse(JSON.stringify(second.topics))
  const promoted = prefillDraftTopic(restored, origin)
  assert.deepEqual(promoted.topics.map(topic => topic.displayName), ['Wi-Fi 体验', '上下行'])
  assert.deepEqual(toTopicSubmissions(promoted.topics), [{ topicId: 'shared' }, { name: '上下行' }])
  assert.deepEqual(toTopicSubmissions(removeDraftTopic(promoted.topics, 0)), [{ name: '上下行' }])
  const retained = prefillDraftTopic(setPrimaryDraftTopic(promoted.topics, 1), { topicId: 'shared', name: '上下行' })
  assert.deepEqual(retained.topics, promoted.topics)
  const full = ['甲网', '乙网', '丙网', '丁网'].reduce((draft, name) =>
    addDraftTopic(draft, { name }).topics, prefilled.topics)
  assert.deepEqual(prefillDraftTopic(full, { topicId: 'other', name: '其他' }), { status: 'limit', topics: full })
  assert.deepEqual(prefillDraftTopic(full, origin), { status: 'selected', topics: full })
})

test('Hub 来源复制后保留来源标记，同名旧选择和跨作用域预填不能洗掉标记', () => {
  const old = { topicId: 'shared', name: '光纤套餐' }
  const source = { appBase: 'https://fixture.invalid/api/v1/apps/topic-app', environment: 'first' }
  const initial = addDraftTopic([], old).topics
  const marked = addDraftTopic(initial, { ...old, hubTopicSource: source })
  assert.equal(marked.status, 'duplicate')
  const copied = marked.topics.map(topic => ({ ...topic }))
  assert.deepEqual(copied[0].hubTopicSource, source)
  assert.deepEqual(prefillDraftTopic(copied, old).topics, copied)
  assert.deepEqual(prefillDraftTopic(copied, { ...old, hubTopicSource: { ...source, environment: 'second' } }), {
    status: 'invalid',
    topics: copied,
    reason: 'scope',
  })
  // 投稿项形状与旧云一致：来源标记只用于部署与去重，不阻止投稿。
  assert.deepEqual(toTopicSubmissions(copied), [{ topicId: 'shared' }])
  assert.deepEqual(toTopicSubmissions(removeDraftTopic(copied, 0)), [])
})
