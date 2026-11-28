import type { BodyInputPhase, BodyTopicTrigger } from '../../src/features/community-hashtags/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与仓库的纯规则测试共用 Node 原生运行器。
import { test } from 'node:test'
import {
  detectBodyTopicTrigger,
  finishBodyTopicTrigger,
  trackBodyTopicQuery,
} from '../../src/features/community-hashtags/index.ts'

function detect(previousBody: string, body: string, cursor: number | undefined, phase: BodyInputPhase = 'committed') {
  return detectBodyTopicTrigger({ previousBody, body, cursor, phase })
}

test('只响应正文开头或 Unicode 空白后刚插入的 ASCII 井号', () => {
  assert.deepEqual(detect('原文', '#原文', 1), { prefix: '', suffix: '原文', query: '' })
  for (const space of [' ', '\n', '\t', '\u0085', '　']) {
    const prefix = `网速😀${space}`
    assert.deepEqual(detect(`${prefix}原文`, `${prefix}#原文`, prefix.length + 1), { prefix, suffix: '原文', query: '' })
  }
  assert.equal(detect('编号1', '编号#1', 3), undefined)
  assert.equal(detect('前，后', '前，#后', 3), undefined)
  assert.equal(detect('原文', '＃原文', 1), undefined)
  assert.equal(detect('原文', '#搜索 原文', 4), undefined)
  assert.equal(detect('正文 #', '正文 #', 4), undefined)
  assert.equal(detect('#a', '#', 1), undefined)
  assert.equal(detect('# 原文', '# 修改', 1), undefined)
  for (const cursor of [undefined, -1, 0, 1.5, 99, Number.NaN]) {
    assert.equal(detect('原文', '#原文', cursor), undefined)
  }
})

test('选区替换只在调用方有原选区时触发，并保持选区外文字', () => {
  const prefix = '前 '
  const suffix = ' 后'
  const previousBody = `${prefix}😀旧文${suffix}`
  const body = `${prefix}#${suffix}`
  const cursor = prefix.length + 1
  assert.equal(detect(previousBody, body, cursor), undefined)
  assert.deepEqual(detectBodyTopicTrigger({
    previousBody,
    previousSelection: { start: prefix.length, end: previousBody.length - suffix.length },
    body,
    cursor,
    phase: 'committed',
  }), { prefix, suffix, query: '' })
  assert.equal(detectBodyTopicTrigger({
    previousBody,
    previousSelection: { start: prefix.length, end: prefix.length + 1 },
    body: '前 #\uDE00旧文 后',
    cursor,
    phase: 'committed',
  }), undefined)
})

test('IME 未提交或未知时不打开，提交用最后一份已确认正文比较', () => {
  const previous = '前 '
  assert.equal(detect(previous, '前 #', 3, 'composing'), undefined)
  assert.equal(detect(previous, '前 #', 3, 'unknown'), undefined)
  assert.equal(detect(previous, '前 网络', 4), undefined)
  assert.deepEqual(detect(previous, '前 #', 3), { prefix: previous, suffix: '', query: '' })
  assert.equal(detect('前 #', '前 #', 3), undefined)
})

test('取消保留原文，确认只消费捕获的区间并还原 UTF-16 光标', () => {
  const prefix = '👩‍💻前　'
  const suffix = '，第二段'
  const trigger: BodyTopicTrigger = { prefix, suffix, query: '' }
  const query = '𠀀网 体验'
  const current = { body: `${prefix}#${query}${suffix}`, cursor: prefix.length + 1 + query.length, phase: 'committed' } as const
  assert.equal(trackBodyTopicQuery(trigger, { ...current, phase: 'composing' }), trigger)
  assert.equal(trackBodyTopicQuery(trigger, { ...current, phase: 'unknown' }), trigger)
  assert.equal(trackBodyTopicQuery(trigger, { ...current, cursor: prefix.length + 2, phase: 'committed' }), trigger)
  assert.equal(finishBodyTopicTrigger(trigger, current, 'select'), current)
  const tracked = trackBodyTopicQuery(trigger, current)
  assert.equal(tracked.query, query)
  assert.equal(finishBodyTopicTrigger(tracked, current, 'cancel'), current)
  for (const phase of ['composing', 'unknown'] as const) {
    const unsettled = { ...current, phase }
    assert.equal(finishBodyTopicTrigger(tracked, unsettled, 'select'), unsettled)
  }
  assert.deepEqual(finishBodyTopicTrigger(tracked, { body: current.body, phase: 'committed' }, 'select'), {
    body: prefix + suffix,
    cursor: prefix.length,
  })
  assert.equal(detect(current.body, current.body, current.cursor), undefined)
})

test('独立搜索框不改正文，过期触发不能误删其他编辑', () => {
  const transition = { body: '首段 # 原文 #tag', cursor: 4, phase: 'committed' } as const
  const trigger = detect('首段  原文 #tag', transition.body, transition.cursor)
  assert.ok(trigger)
  assert.deepEqual(finishBodyTopicTrigger(trigger, transition, 'select'), { body: '首段  原文 #tag', cursor: 3 })
  const changed = { body: '首段 # 新原文 #tag', cursor: 4, phase: 'committed' } as const
  assert.equal(trackBodyTopicQuery(trigger, changed), trigger)
  assert.equal(finishBodyTopicTrigger(trigger, changed, 'select'), changed)
})
