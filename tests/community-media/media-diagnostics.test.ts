import type { MediaFailureEvent } from '../../src/features/community-media/media-diagnostics.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mediaDiagnosticsEnabled, readErrorDetails } from '../../src/features/community-media/media-diagnostics.ts'

/*
 * 配图失败在页面上只有一句「上传失败」，Hub 的 422 明细是唯一能指出「哪张图哪个字段」的信息。
 * 这两个函数一个负责原样取出、一个负责门控输出，任何一边错都会让字段级拒绝继续不可查。
 */

test('默认不开启诊断：正式包不在用户设备上留调试输出', () => {
  // 纯 Node 加载时没有 `import.meta.env`；构建期开关未设置也必须是 false。
  assert.equal(mediaDiagnosticsEnabled, false)
})

test('从 Hub 的错误回包里原样取出 code 与逐项 details.issues', () => {
  assert.deepEqual(
    readErrorDetails({
      code: 'invalid_input',
      message: '请求参数不合法',
      details: { issues: [{ index: 1, key: 'images', reason: 'invalid' }] },
    }),
    { code: 'invalid_input', issues: [{ index: 1, key: 'images', reason: 'invalid' }] },
  )
  // 缺 index 的整单问题（如未知查询键）也要保留，只带已知字段。
  assert.deepEqual(
    readErrorDetails({ code: 'invalid_input', details: { issues: [{ key: 'state', reason: 'unknown' }] } }),
    { code: 'invalid_input', issues: [{ key: 'state', reason: 'unknown' }] },
  )
})

test('回包形状不符时返回空明细，不臆造字段、不把非对象当错误体', () => {
  for (const body of [undefined, null, 'oops', 42, [], { code: 7, details: 'x' }, { details: { issues: 'nope' } }, { details: null }]) {
    assert.deepEqual(readErrorDetails(body), {}, JSON.stringify(body))
  }
  // 非对象 issue 项被跳过，合法项保留。
  assert.deepEqual(
    readErrorDetails({ code: 'invalid_input', details: { issues: [null, 'x', { index: 0, key: 'images', reason: 'invalid' }] } }),
    { code: 'invalid_input', issues: [{ index: 0, key: 'images', reason: 'invalid' }] },
  )
})

test('事件允许带图片标识，便于多轮重试时对上「哪张图第几次」', () => {
  // 只断言形状契约：两个标识各自可选，缺失时不补造。
  const withBoth: MediaFailureEvent = { stage: 'reserve', status: 422, image: { localImageId: 'a', imageId: 'b' } }
  const withLocal: MediaFailureEvent = { stage: 'upload', status: 405, image: { localImageId: 'a' } }
  const withoutImage: MediaFailureEvent = { stage: 'response', status: 200 }
  assert.equal(withBoth.image?.localImageId, 'a')
  assert.equal(withLocal.image?.imageId, undefined)
  assert.equal(withoutImage.image, undefined)
})
