import assert from 'node:assert/strict'
// eslint-disable-next-line test/no-import-node-test -- 与其他前端契约测试共用 Node 原生测试运行器。
import { test } from 'node:test'
import { describeAuthorReadError } from '../../src/features/community-author/client.ts'
import { describeReadError } from '../../src/features/community/index.ts'
import { describeModerationError } from '../../src/features/moderation/presentation.ts'
import { serviceUnavailable } from '../../src/features/service-availability/copy.ts'
import { WechatCloudError } from '../../src/platform/wechat/cloud.ts'

// 缺少云配置时用户看到的是部署事实，不是产品策略：既不能说「功能未开放」，也不能承诺重试。
// 这四个入口覆盖社区读、社区写、作者读和举报，改文案时必须一起守住。
const notConfigured = () => new WechatCloudError('not-configured')
const forbidden = ['暂未开放', '未启用', '未开放', '稍后重试', '功能']

test('未配置后端时统一说服务暂不可用，不暗示功能规划', () => {
  assert.equal(serviceUnavailable('社区'), '社区服务暂不可用。')

  const messages = [
    describeReadError(notConfigured(), '请稍后重试。'),
    describeAuthorReadError(notConfigured()),
    describeModerationError(notConfigured(), '请稍后重试。'),
  ]
  for (const message of messages) {
    assert.match(message, /服务暂不可用/, message)
    for (const word of forbidden) {
      assert.ok(!message.includes(word), `${message} 不应出现「${word}」`)
    }
  }
})

test('服务名来自调用方，未配置的判定只看 not-configured', () => {
  assert.equal(describeReadError(notConfigured(), '备选文案'), serviceUnavailable('社区'))
  assert.equal(describeAuthorReadError(notConfigured()), serviceUnavailable('作者'))
  assert.equal(describeModerationError(notConfigured(), '备选文案'), serviceUnavailable('举报'))

  // 传输或响应故障是可重试的运行时问题，仍走各自兜底，不被改写成「未配置」结论。
  assert.equal(describeReadError(new WechatCloudError('transport'), '请稍后重试。'), '请稍后重试。')
  assert.equal(describeModerationError(new WechatCloudError('transport'), '稍后可以重试查询。'), '稍后可以重试查询。')
})
