import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { buildTestArtifact } from 'weapp-vite/test'
import { withoutPrecisionEnv } from '../support/clean-env.ts'

/*
 * 配图诊断开关必须在正式产物里消失，而不只是「默认不打印」。
 *
 * 这条用例编译真实产物再逐文件搜索：只要能命中 `[media]` 前缀，就说明诊断字符串
 * 留在了用户设备上。AGENTS.md 要求正式包不留调试输出，靠读代码无法证明这一点——
 * 上一轮 `[network]` 就因为条件写法不对差点整句留下（见 network-diagnostics.ts 的说明）。
 */

async function releaseArtifact(t: TestContext): Promise<string> {
  return withoutPrecisionEnv(async () => {
    await mkdir('.tmp', { recursive: true })
    const directory = await mkdtemp(resolve('.tmp', 'precision-media-diag-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    // 不传 configFile 即为默认（正式）构建：`import.meta.env.DEV` 注入 false，开关保持关闭。
    const result = await buildTestArtifact({ outDir: directory })
    return result.miniprogramRootPath
  })
}

function readAll(directory: string): string {
  const collected: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      collected.push(readAll(full))
      continue
    }
    if (entry.name.endsWith('.js')) {
      collected.push(readFileSync(full, 'utf8'))
    }
  }
  return collected.join('\n')
}

test('正式产物不保留配图诊断输出', async (t) => {
  const root = await releaseArtifact(t)
  const code = readAll(root)
  assert.ok(code.length > 0, '产物为空，无法判断诊断是否被摇掉')
  // `[media]` 是 reportMediaFailure 的固定前缀，出现在产物里就代表整段诊断进了包。
  assert.equal(code.includes('[media]'), false, '正式产物里不应出现 [media] 诊断前缀')
  // 环境变量名同样不该留下：它是构建期开关，固化到产物说明判断没有静态求值。
  assert.equal(code.includes('VITE_PRECISION_SPEED_MEDIA_DIAGNOSTICS'), false, '正式产物里不应出现诊断开关名')
})
