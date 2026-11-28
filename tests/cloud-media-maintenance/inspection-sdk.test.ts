import type { AddressInfo } from 'node:net'
import type { MediaObjectKind } from '../../server/modules/community-media/model.ts'
import { strict as assert } from 'node:assert'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 用 Node 24.11.1 独立验证锁定 SDK 的真实 HTTP 路径。
import { test as it } from 'node:test'
import { createCloudbaseMaintenancePersistence } from '../../server/adapters/cloudbase/media-maintenance/runtime/cloudbase.mts'
import { latch } from '../community-media-review/fixture.ts'

type Initialize = NonNullable<Parameters<typeof createCloudbaseMaintenancePersistence>[0]['initialize']>
type Document = Record<string, unknown>

it('锁定 SDK 对独占范围点读并原子推进版本，回执丢失后复读持久状态', { timeout: 10_000 }, async () => {
  assert.equal(process.version, 'v24.11.1')
  const require = createRequire(new URL('../../server/adapters/cloudbase/media-maintenance/runtime/package.json', import.meta.url))
  const { init } = require('@cloudbase/node-sdk') as { init: Initialize }
  const { EJSON } = require('bson')
  assert.equal(require('@cloudbase/node-sdk/package.json').version, '3.17.2')
  assert.equal(require('@cloudbase/database/package.json').version, '1.5.1')

  const rows = new Map<string, Document>()
  const actions: string[] = []
  const failures: unknown[] = []
  const scope = { appId: 'wx-inspection-fixture', environmentId: 'inspection-fixture-env' }
  const bucket = 'inspection-fixture-1250000000'
  const prefix = 'community-media/sealed/'
  const marker = `${prefix}路径/前缀 %2F+\t `
  const key = createHash('sha256').update(JSON.stringify(['precision.media.inspection.v1', scope.appId, scope.environmentId, bucket, prefix])).digest('hex')
  const readEntered = latch()
  const readClosed = latch()
  let holdRead = false
  let loseWrite: 'before' | 'after' | undefined
  let responseError: string | undefined
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(chunk)
      }
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const { action, collectionName, envName, query, data } = body
      actions.push(action)
      assert.equal(collectionName, 'media_inspection_cursors')
      assert.match(req.headers.authorization ?? '', /inspection-(first|second)-id/)
      assert.match(body.sessionToken, /^inspection-(first|second)-token$/)
      const reply = (body: unknown) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(body))
      }
      if (responseError) {
        reply({ code: responseError, message: 'private synthetic database failure' })
        return
      }
      const filter: Document = query && EJSON.parse(query)
      const rowKey = (id: unknown) => JSON.stringify([envName, id])
      if (action === 'database.getDocument') {
        assert.equal(body.limit, 1)
        assert.deepEqual(Object.keys(filter), ['_id'])
        assert.match(String(filter._id), /^[\da-f]{64}$/)
        if (holdRead) {
          res.once('close', readClosed.release)
          readEntered.release()
          return
        }
        const current = rows.get(rowKey(filter._id))
        reply({ data: { list: current ? [EJSON.stringify(current)] : [] } })
        return
      }
      const lost = loseWrite
      loseWrite = undefined
      if (lost === 'before') {
        res.destroy()
        return
      }
      let response: unknown
      if (action === 'database.insertDocument') {
        assert.equal(data.length, 1)
        const row = EJSON.parse(data[0])
        assert.equal(row._id, key)
        assert.equal(row.appId, scope.appId)
        assert.equal(row.environmentId, envName)
        assert.equal(row.bucket, bucket)
        assert.equal(row.prefix, prefix)
        const address = rowKey(row._id)
        if (rows.has(address)) {
          reply({ code: 'DATABASE_DUPLICATE_WRITE', message: 'fixture duplicate' })
          return
        }
        rows.set(address, row)
        response = { data: { insertedIds: [row._id] } }
      }
      else {
        assert.equal(action, 'database.modifyDocument')
        assert.equal(body.upsert, false)
        assert.equal(body.multi, false)
        assert.equal(body.merge, true)
        assert.deepEqual(filter, { _id: key, ...scope, bucket, prefix, version: filter.version })
        const { $set } = EJSON.parse(data)
        assert.deepEqual(Object.keys($set).sort(), ['marker', 'version'])
        const address = rowKey(filter._id)
        const current = rows.get(address)
        const matches = current && Object.entries(filter).every(([key, value]) => current[key] === value)
        if (matches) {
          rows.set(address, { ...current, ...$set })
        }
        response = { data: { updated: matches ? 1 : 0 } }
      }
      if (lost === 'after') {
        res.destroy()
      }
      else {
        reply(response)
      }
    }
    catch (error) {
      failures.push(error)
      res.destroy()
    }
  })
  const platform = { TENCENTCLOUD_RUNENV: 'SCF', TENCENTCLOUD_REGION: 'ap-shanghai', SCF_NAMESPACE: 'test' }
  const previous = Object.keys(platform).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, platform)
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const budget = { stopAtMs: Date.now() + 8000, signal: AbortSignal.timeout(8000) }
    const kind = 'sealed'
    const client = (name = 'first', target = scope, targetBucket = bucket, kinds: MediaObjectKind[] = ['sealed']) =>
      createCloudbaseMaintenancePersistence({
        scope: target,
        region: 'ap-shanghai',
        inspection: { bucket: targetBucket, kinds },
        initialize: config => init({ ...config, serviceUrl: `http://127.0.0.1:${port}/admin` }),
      })({
        ...budget,
        roleCredentials: { secretId: `inspection-${name}-id`, secretKey: 'synthetic-key', sessionToken: `inspection-${name}-token` },
      }).inspectionCursors!
    const first = client()
    const second = client('second')
    assert.deepEqual(await Promise.all([first.read(kind, budget), second.read(kind, budget)]), [null, null])
    const created = await Promise.all([
      first.advance({ kind, version: null, marker }, budget),
      second.advance({ kind, version: null, marker }, budget),
    ])
    assert.deepEqual(created.sort(), [false, true])

    const [checkpoint, same] = await Promise.all([first.read(kind, budget), second.read(kind, budget)])
    assert.ok(checkpoint)
    assert.deepEqual(same, checkpoint)
    assert.equal(checkpoint.marker, marker)
    const terminal = { kind, version: checkpoint.version, marker: null } as const
    const advanced = await Promise.all([first.advance(terminal, budget), second.advance(terminal, budget)])
    assert.deepEqual(advanced.sort(), [false, true])
    const finished = await first.read(kind, budget)
    assert.ok(finished)
    assert.equal(finished.marker, null)
    assert.notEqual(finished.version, checkpoint.version)
    assert.equal(await first.advance(terminal, budget), false)
    assert.equal(await first.advance({ kind, version: null, marker }, budget), false)

    const next = { kind, version: finished.version, marker } as const
    loseWrite = 'before'
    await assert.rejects(first.advance(next, budget))
    assert.deepEqual(await second.read(kind, budget), finished)
    loseWrite = 'after'
    await assert.rejects(first.advance(next, budget))
    const recovered = await second.read(kind, budget)
    assert.ok(recovered)
    assert.equal(recovered.marker, marker)
    assert.notEqual(recovered.version, finished.version)
    assert.equal(await first.advance(next, budget), false)

    assert.equal(await client('first', { ...scope, appId: 'other-app' }).read(kind, budget), null)
    assert.equal(await client('first', { ...scope, environmentId: 'other-env' }).read(kind, budget), null)
    assert.equal(await client('first', scope, 'other-bucket-1250000000').read(kind, budget), null)
    assert.equal(await client('first', scope, bucket, ['derived']).read('derived', budget), null)
    const address = JSON.stringify([scope.environmentId, key])
    const stored = rows.get(address)
    assert.ok(stored)
    rows.set(address, { ...stored, environmentId: 'other-env' })
    await assert.rejects(first.read(kind, budget), { code: 'UNAVAILABLE' })
    rows.set(address, { ...stored, marker: 'community-media/derived/elsewhere' })
    await assert.rejects(first.read(kind, budget), { code: 'UNAVAILABLE' })
    rows.set(address, stored)

    for (const code of ['DATABASE_COLLECTION_NOT_EXIST', 'PERMISSION_DENIED']) {
      responseError = code
      await assert.rejects(first.read(kind, budget))
      await assert.rejects(first.advance(next, budget))
    }
    responseError = undefined
    const before = actions.length
    await assert.rejects(first.read('derived', budget), { code: 'UNAVAILABLE' })
    await assert.rejects(first.read('__proto__' as MediaObjectKind, budget), { code: 'UNAVAILABLE' })
    await assert.rejects(first.advance({ ...next, marker: 'community-media/derived/elsewhere' }, budget), { code: 'UNAVAILABLE' })
    await assert.rejects(first.advance(next, { ...budget, stopAtMs: Date.now() }), { code: 'UNAVAILABLE' })
    const controller = new AbortController()
    const cancellable = { ...budget, signal: controller.signal }
    holdRead = true
    const aborted = assert.rejects(first.read(kind, cancellable))
    await readEntered.wait
    controller.abort()
    await aborted
    await readClosed.wait
    await assert.rejects(first.advance(next, cancellable))
    assert.deepEqual(actions.slice(before), ['database.getDocument'])
    assert.equal(rows.size, 1)
    assert.equal(rows.get(address), stored)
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
    assert.deepEqual(failures, [])
  }
})
