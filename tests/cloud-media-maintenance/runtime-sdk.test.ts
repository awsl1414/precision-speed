import type { AddressInfo } from 'node:net'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 真实 SDK 传输在 Node 24.11.1 的环回替身下验收。
import { test as it } from 'node:test'
import { createCloudbaseMaintenancePersistence } from '../../server/adapters/cloudbase/media-maintenance/runtime/cloudbase.mts'
import { latch } from '../community-media-review/fixture.ts'

type Initialize = NonNullable<Parameters<typeof createCloudbaseMaintenancePersistence>[0]['initialize']>

it('锁定的 CloudBase SDK 使用本次角色签名，取消时销毁实际 HTTP 请求并阻止迟到提交', { timeout: 7000 }, async () => {
  const entered = latch()
  const closed = latch()
  const calls: { action: string, auth?: string, token: string, environment: string }[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(chunk)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString())
    calls.push({ action: body.action, auth: req.headers.authorization, token: body.sessionToken, environment: body.envName })
    res.setHeader('Content-Type', 'application/json')
    if (body.action === 'database.startTransaction') {
      res.end(JSON.stringify({ transactionId: 'fixture-transaction' }))
    }
    else if (body.transactionId && body.action === 'database.getDocument') {
      res.once('close', closed.release)
      entered.release()
    }
    else {
      res.end(JSON.stringify({ data: { list: [] } }))
    }
  })
  const platform = { TENCENTCLOUD_RUNENV: 'SCF', TENCENTCLOUD_REGION: 'ap-shanghai', SCF_NAMESPACE: 'test' }
  const previous = Object.keys(platform).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, platform)
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const require = createRequire(new URL('../../server/adapters/cloudbase/media-maintenance/runtime/package.json', import.meta.url))
    const { init } = require('@cloudbase/node-sdk') as { init: Initialize }
    assert.equal(require('@cloudbase/node-sdk/package.json').version, '3.17.2')
    assert.equal(require('@cloudbase/database/package.json').version, '1.5.1')
    const open = createCloudbaseMaintenancePersistence({
      scope: { appId: 'wx-fixture', environmentId: 'test-env' },
      region: 'ap-shanghai',
      initialize: config => init({ ...config, serviceUrl: `http://127.0.0.1:${port}/admin` }),
    })
    const stopAtMs = Date.now() + 5000
    const stores = open({
      stopAtMs,
      signal: AbortSignal.timeout(5000),
      roleCredentials: { secretId: 'scf-fixture-id', secretKey: 'scf-fixture-key', sessionToken: 'scf-fixture-token' },
    })
    assert.deepEqual(await stores.imageReview.scanDue({ nowMs: 10, limit: 50 }), [])
    assert.deepEqual(await stores.media.scanCleanup({ nowMs: 10, limit: 50 }), [])
    assert.ok(calls.length > 5 && calls.every(call => call.token === 'scf-fixture-token'
      && call.environment === 'test-env' && call.auth?.includes('scf-fixture-id')))

    const budget = new AbortController()
    const failed = assert.rejects(stores.media.transaction(tx => tx.getObject('community-media/sealed/fixture'), {
      stopAtMs: Math.min(stopAtMs, Date.now() + 1500),
      signal: budget.signal,
    }))
    await entered.wait
    budget.abort()
    await failed
    await closed.wait
    assert.equal(calls.some(call => call.action === 'database.commitTransaction'), false)
  }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key]
      }
      else {
        process.env[key] = value
      }
    }
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
