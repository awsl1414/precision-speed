import type { CloudFailureV1 } from '../../shared/cloud/index.ts'
import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与社区写契约测试共用 Node 内置运行器。
import { test } from 'node:test'
import { describePostScoreError, describeWriteError } from '../../src/features/community/write.ts'

type Failure = CloudFailureV1['error']

function unsupported(...fields: string[]): Failure {
  return { code: 'NOT_IMPLEMENTED', retryable: false, issues: fields.map(field => ({ field, reason: 'unsupported' })) }
}

// Hub 未交付帖子附件时回 422 not_implemented（T36 §4）。这类拒绝不是用户填错、也不是
// 依赖故障，文案一旦指回输入或提示重试，用户就会一直改自己的内容而发不出去。
test('附件能力未实现时不说用户填错，也不提示稍后重试', () => {
  const failures: Failure[] = [unsupported('scoreReport'), unsupported('imageIds', 'scoreReport'), { code: 'NOT_IMPLEMENTED', retryable: false }]
  for (const failure of failures) {
    const message = describeWriteError(failure, 'community.submitPost')
    assert.ok(message.includes('尚未实现'), message)
    assert.ok(!message.includes('填写内容'), message)
    assert.ok(!message.includes('稍后重试'), message)
  }
  assert.ok(describeWriteError(unsupported('imageIds'), 'community.submitPost').includes('图片'))
  // 测速记录先命中 describePostScoreError；文案只说测速记录，不把图片也拉进来。
  assert.ok(describeWriteError(unsupported('scoreReport'), 'community.submitPost').includes('测速记录'))
})

test('测速记录的 unsupported 与「这条记录本身不可用」分开', () => {
  const notImplemented = describePostScoreError(unsupported('scoreReport'))
  assert.ok(notImplemented.includes('尚未实现'), notImplemented)
  assert.ok(!notImplemented.includes('更换'), notImplemented)
  // 旧云的 `INVALID_SCORE` 已随旧云类型链删除：Hub 用 `422 invalid_input` + issues 表达同一事实。
  assert.ok(describePostScoreError({ code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'scoreReport', reason: 'invalid' }] }).includes('这条测速记录无法使用'))
  // 别的字段标 unsupported 时不冒充测速记录问题。
  assert.equal(describePostScoreError(unsupported('imageIds')), '')
})

test('输入错误仍指向用户可修改的字段', () => {
  assert.equal(
    describeWriteError({ code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'title', reason: 'length' }] }, 'community.submitPost'),
    '请检查标题的填写内容。',
  )
  // 422 invalid_input 里的 unsupported 同样按未实现能力解释，不指向填写内容。
  const message = describeWriteError({ code: 'BAD_REQUEST', retryable: false, issues: [{ field: 'imageIds', reason: 'unsupported' }] }, 'community.submitPost')
  assert.ok(message.includes('尚未实现'), message)
  assert.ok(!message.includes('填写内容'), message)
})
