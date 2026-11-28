import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与正文触发规则共用 Node 运行器。
import { test } from 'node:test'
import { createComposeBodyInput } from '../../src/features/community-hashtags/compose-body.ts'

test('合成过程中保留已提交正文，合成完成并取得光标才触发', () => {
  const input = createComposeBodyInput()
  input.reset('😀 旧文')
  input.compositionStart()
  assert.equal(input.input({ value: '😀 #旧文', cursor: 4 }), undefined)
  assert.deepEqual(input.compositionEnd({ value: '😀 #旧文' }), { body: '😀 #旧文', trigger: undefined })
  assert.deepEqual(input.input({ value: '😀 #旧文', cursor: 4 })?.trigger, { prefix: '😀 ', suffix: '旧文', query: '' })
  assert.deepEqual(input.finish('select'), { body: '😀 旧文', cursor: 3 })
})

test('正文搜索词与井号一起消费，取消完整保留，且同一井号不会重复打开', () => {
  const input = createComposeBodyInput()
  input.reset('前 后')
  assert.ok(input.input({ value: '前 #后', cursor: 3 })?.trigger)
  assert.equal(input.input({ value: '前 #测速后', cursor: 5 })?.trigger?.query, '测速')
  assert.deepEqual(input.finish('cancel'), { body: '前 #测速后', cursor: 5, phase: 'committed' })
  assert.equal(input.input({ value: '前 #测速后', cursor: 5 })?.trigger, undefined)

  input.reset('前 后')
  input.input({ value: '前 #后', cursor: 3 })
  input.input({ value: '前 #测速后', cursor: 5 })
  assert.deepEqual(input.finish('select'), { body: '前 后', cursor: 2 })
})

test('结束事件无正文时由最终输入或失焦保存，多字符合成和失焦均不打开选择器', () => {
  const input = createComposeBodyInput()
  input.reset('正文 ')
  assert.equal(input.input({ value: '正文 #', cursor: 4, isComposing: true }), undefined)
  input.compositionEnd()
  assert.deepEqual(input.input({ value: '正文 宽带', cursor: 6 }), { body: '正文 宽带', trigger: undefined })

  input.reset('正文 ')
  input.compositionStart()
  input.compositionEnd()
  assert.deepEqual(input.blur({ value: '正文 #', cursor: 4 }), { body: '正文 #', trigger: undefined })
  assert.equal(input.input({ value: '正文 #', cursor: 4 })?.trigger, undefined)
})
