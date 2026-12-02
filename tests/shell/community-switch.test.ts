/* eslint-disable test/no-import-node-test -- 沿用项目的 Node 测试运行器，无需额外依赖。 */
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { buildTestArtifact } from 'weapp-vite/test'
import { communityEnabled } from '../../src/platform/wechat/community-env.ts'
import { tabBarItems, tabBarItemsFor, tabPaths } from '../../src/platform/wechat/navigation.ts'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

// 社区总开关只在一个源码常量里（community-env.ts）。这里锁住它在底栏上的两个方向，
// 以及静态 app.json 与运行期底栏取的是同一份列表——后者是本常量方案的全部意义：
// 构建期 env 做不到这一点，因为 app.json 的宏求值读不到 import.meta.env。
const communityTabPaths = tabBarItemsFor(true).map(item => item.pagePath)
const noCommunityTabPaths = tabBarItemsFor(false).map(item => item.pagePath)

test('开关关闭：底栏 3 项，顺序为测速、排行、说明，不含社区页', () => {
  assert.equal(noCommunityTabPaths.length, 3)
  assert.deepEqual(noCommunityTabPaths, [tabPaths.speed, tabPaths.ranking, tabPaths.about])
  assert.ok(!noCommunityTabPaths.includes(tabPaths.community))
})

test('开关开启：底栏 4 项，社区在排行与说明之间', () => {
  assert.equal(communityTabPaths.length, 4)
  assert.deepEqual(communityTabPaths, [tabPaths.speed, tabPaths.ranking, tabPaths.community, tabPaths.about])
})

test('tabBarItems 就是当前开关下那份列表，不另写一份', () => {
  // 逐项相等，而不是引用相等：纯函数每次调用都返回新数组。
  assert.deepEqual(tabBarItems.map(item => item.pagePath), tabBarItemsFor(communityEnabled).map(item => item.pagePath))
  assert.equal(tabBarItems.length, communityEnabled ? 4 : 3)
  assert.equal(tabBarItems.some(item => item.pagePath === tabPaths.community), communityEnabled)
})

test('真实构建：app.json 的 tabBar.list 与 tabBarItems 逐项一致', async (t: TestContext) => {
  // 编译产物会把 import.meta.env.VITE_PRECISION_* 固化，本机 .env.local 会让闭锁场景变成联调场景。
  // 本用例不断言这些键，但沿用项目约定：编译真实产物一律在清空这些键的环境里进行。
  const appConfigPath = await withoutPrecisionEnv(async () => {
    await mkdir('.tmp', { recursive: true })
    const directory = await mkdtemp(resolve('.tmp', 'precision-shell-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const artifact = await buildTestArtifact({ outDir: directory })
    return artifact.appConfigPath
  })
  const appConfig = JSON.parse(readFileSync(appConfigPath, 'utf8')) as { tabBar: { list: unknown[] } }
  assert.deepEqual(
    appConfig.tabBar.list.map(item => (item as { pagePath: string }).pagePath),
    tabBarItems.map(item => item.pagePath),
  )
  assert.equal(appConfig.tabBar.list.length, tabBarItems.length)
})
