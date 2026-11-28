import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
// eslint-disable-next-line test/no-import-node-test -- 交付预检需要在实际 Node 24.11.1 进程中解包并加载入口。
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspectArtifact } from '../../server/adapters/cloudbase/preflight.mjs'

const release = fileURLToPath(new URL('../../server/adapters/cloudbase/release.mjs', import.meta.url))
const env = { PATH: process.env.PATH }

function scratch(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'precision-delivery-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function makeArchive(output, files, mode = 0o755) {
  const source = join(output, 'source')
  for (const [file, contents] of Object.entries(files)) {
    const path = join(source, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  if (files.scf_bootstrap) {
    chmodSync(join(source, 'scf_bootstrap'), mode)
  }
  const archive = join(output, 'test.zip')
  const zip = spawnSync('zip', ['-qX', archive, ...Object.keys(files)], { cwd: source, env })
  assert.equal(zip.status, 0)
  return { archive, runtime: source, directory: join(output, 'unpacked'), env }
}

const manifest = JSON.stringify({ type: 'commonjs', dependencies: {} })
const lock = JSON.stringify({ packages: { '': { dependencies: {} } } })
const config = { 'package.json': manifest, 'package-lock.json': lock }

test('目标和输出路径校验在构建前失败', (t) => {
  assert.equal(process.version, 'v24.11.1')
  const parent = scratch(t)
  const target = ['--app-id', 'wx0000000000000000', '--env-id', 'fixture-scf', '--region', 'ap-shanghai']
  for (const [args, error] of [
    [['--out', join(parent, 'release')], /--app-id/],
    [[...target.slice(0, -2), '--out', join(parent, 'release')], /--region/],
    [[...target, '--out', parent], /上级必须是现有目录/],
    [[...target, '--out', join(parent, 'missing', 'release')], /上级必须是现有目录/],
  ]) {
    const probe = spawnSync(process.execPath, [release, ...args], { env, encoding: 'utf8' })
    assert.equal(probe.status, 1)
    assert.match(probe.stderr, error)
    assert.equal(probe.stdout, '')
  }
})

test('事件包要求锁文件里的生产依赖确实安装到包内', (t) => {
  const dependency = 'node_modules/example/package.json'
  const files = {
    ...config,
    'index.js': 'module.exports.main = () => {}',
    'package-lock.json': JSON.stringify({ packages: { '': { dependencies: { example: '1.0.0' } }, 'node_modules/example': { version: '1.0.0' } } }),
    [dependency]: JSON.stringify({ name: 'example', version: '2.0.0' }),
  }
  assert.throws(() => inspectArtifact({ ...makeArchive(scratch(t), files), name: 'precision_business', type: 'Event' }), /依赖与锁文件不一致/)
})

test('Web 包拒绝缺少执行权限或使用错误 Node 路径的 bootstrap', (t) => {
  const files = { ...config, 'index.js': '', 'scf_bootstrap': '#!/bin/bash\nexec /var/lang/node24/bin/node ./index.js\n' }
  const name = 'precision_media_http'
  assert.throws(() => inspectArtifact({ ...makeArchive(scratch(t), files, 0o644), name, type: 'HTTP' }), /0755/)
  const badPath = { ...files, scf_bootstrap: files.scf_bootstrap.replace('node24', 'node20') }
  assert.throws(() => inspectArtifact({ ...makeArchive(scratch(t), badPath), name, type: 'HTTP' }), /Node.js 24.11 的绝对路径/)
})

test('维护 ZIP 拒绝缺少原生依赖或用其他平台文件替代', (t) => {
  const addon = 'node_modules/@img/sharp-linux-x64'
  const vips = 'node_modules/@img/sharp-libvips-linux-x64'
  const platform = { os: ['linux'], cpu: ['x64'], libc: ['glibc'], optional: true }
  const packages = { '': { dependencies: {} }, [addon]: { ...platform, version: '0.35.5' }, [vips]: { ...platform, version: '1.3.4' } }
  const files = {
    ...config,
    'index.js': 'module.exports.main = () => {}',
    'maintenance.mjs': '',
    'sanitize.mjs': '',
    'package-lock.json': JSON.stringify({ packages }),
  }
  const name = 'precision_maintenance'
  assert.throws(() => inspectArtifact({ ...makeArchive(scratch(t), files), name, type: 'Event' }), /缺少维护包原生依赖/)
  const wrongBinary = {
    ...files,
    [`${addon}/package.json`]: JSON.stringify(packages[addon]),
    [`${vips}/package.json`]: JSON.stringify(packages[vips]),
    [`${addon}/lib/sharp-linux-x64-0.35.5.node`]: 'fixture foreign format',
  }
  assert.throws(() => inspectArtifact({ ...makeArchive(scratch(t), wrongBinary), name, type: 'Event' }), /需要 Linux x64 glibc 动态库/)
})
