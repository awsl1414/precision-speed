import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildTestArtifact } from 'weapp-vite/test'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

/*
 * 界面约定的产物级验收（`precision-speed-interface` 规格）。
 *
 * 断言读编译后的 wxss/wxml，而不是源码：v-if 会被折进 `<block wx:if>`、scoped 样式会加
 * `data-v-*` 类，只读 `.vue` 源文件证明不了宿主实际收到什么。编译一律经 `withoutPrecisionEnv`
 * 包住，避免本机 `.env.local` 把闭锁产物变成联调产物。
 */

async function buildArtifact(t: TestContext) {
  await mkdir('.tmp', { recursive: true })
  const directory = await mkdtemp(resolve('.tmp', 'precision-speed-ui-controls-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const artifact = await withoutPrecisionEnv(() => buildTestArtifact({ outDir: directory }))
  const read = (path: string) => readFileSync(join(artifact.miniprogramRootPath, path), 'utf8')
  return { read }
}

/** 取出选择器命中的第一条规则体；断言失败时带上选择器名，便于定位。scoped 样式会追加 `.data-v-*` 类。 */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`${escaped}(?:\\.data-v-[\\w-]+)?\\{[^}]*\\}`))
  assert.ok(match, `编译产物里找不到 ${selector} 规则`)
  return match[0]
}

test('全站按钮居中由一条共用规则提供，发帖页头部标题单行省略', async (t) => {
  const { read } = await buildArtifact(t)

  // 1. 共用规则：元素级 `button` 覆盖原生默认的 `text-align: left`。
  const appCss = read('app.wxss')
  const shared = ruleBody(appCss, 'button')
  assert.match(shared, /text-align:center/)

  // 2. 社区基础按钮不再逐条补 text-align：改成显式 flex 居中，去掉对齐类补偿。
  const composeCss = read('community/pages/compose.wxss')
  for (const selector of ['.community-more', '.community-primary']) {
    const body = ruleBody(composeCss, selector)
    assert.match(body, /align-items:center/, `${selector} 必须显式垂直居中`)
    assert.match(body, /justify-content:center/, `${selector} 必须显式水平居中`)
    assert.doesNotMatch(body, /text-align:center/, `${selector} 的 text-align 补偿已由共用规则接管`)
  }

  // 3. 头部标题：单行省略，不再逐字换行成竖排；动作区不被压缩。
  const headerCss = read('components/AppHeader.wxss')
  const title = ruleBody(headerCss, '.app-header__title')
  assert.doesNotMatch(title, /overflow-wrap:\s*anywhere/)
  assert.match(title, /white-space:nowrap/)
  assert.match(title, /overflow:hidden/)
  assert.match(title, /text-overflow:ellipsis/)
  const actions = ruleBody(headerCss, '.app-header__actions')
  assert.match(actions, /flex:none/)
  assert.match(actions, /white-space:nowrap/)

  // 发帖页头部确实用这对规则：标题 + 「我的发帖」动作同屏存在。
  const composeWxml = read('community/pages/compose.wxml')
  assert.match(composeWxml, /<app-header[^>]*title="[^"]*发布帖子/)
  assert.match(composeWxml, /community-more compose-mine[^"]*"[^>]*> 我的发帖 /)
  assert.match(composeWxml, /<weapp-slot-wrapper slot="actions">/)
})

test('排行本人行的撤回按钮在右侧分组，他人行右侧留空不错位', async (t) => {
  const { read } = await buildArtifact(t)

  const wxml = read('pages/ranking/index.wxml')
  // 右组容器无条件渲染：他人行只缺按钮，不缺点位。
  assert.match(wxml, /<view class="ranking-row__actions[^>]*>/)
  // 左组持有时间、来源与截止，右组持有撤回。
  const head = wxml.slice(wxml.indexOf('ranking-row__head'))
  const metaAt = head.indexOf('ranking-row__meta')
  const actionsAt = head.indexOf('ranking-row__actions')
  const withdrawAt = head.indexOf('ranking-row__withdraw')
  assert.ok(metaAt > 0 && actionsAt > metaAt && withdrawAt > actionsAt, '撤回按钮必须落在左侧信息组之后的右侧分组里')
  assert.equal(head.slice(0, actionsAt).includes('ranking-row__withdraw'), false)

  const css = read('pages/ranking/index.wxss')
  const headRule = ruleBody(css, '.ranking-row__head')
  assert.match(headRule, /justify-content:space-between/)
  assert.match(headRule, /display:flex/)
  assert.match(ruleBody(css, '.ranking-row__meta'), /flex:(?:1 1 auto|auto)/)
  assert.match(ruleBody(css, '.ranking-row__actions'), /flex:none/)
})

test('测速结果、历史、排行与社区都不展示节点，节点字段仍在数据层', async (t) => {
  const { read } = await buildArtifact(t)

  for (const path of [
    'features/speed-test/ui/SpeedTestCard.wxml',
    'history/pages/index.wxml',
    'history/pages/detail.wxml',
    'pages/ranking/index.wxml',
    'features/community/PublicScoreAttachment.wxml',
  ]) {
    assert.doesNotMatch(read(path), /nodeLabel|nodeId/, `${path} 不能渲染节点标识`)
  }

  // 只是不展示：节点字段仍在数据层——本机记录保留，提交体照发（见 result-reporting 用例）。
})
