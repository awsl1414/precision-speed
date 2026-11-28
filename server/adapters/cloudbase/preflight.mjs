import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'

const node24Path = '/var/lang/node24/bin/node'
const sharpPlatform = 'linux-x64'
const sharpAddon = `node_modules/@img/sharp-${sharpPlatform}`
const sharpVips = `node_modules/@img/sharp-libvips-${sharpPlatform}`

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function checkLockedDependencies(directory, source, name) {
  const lock = readFileSync(join(directory, 'package-lock.json'))
  for (const file of ['package.json', 'package-lock.json']) {
    assert.ok(readFileSync(join(directory, file)).equals(readFileSync(join(source, file))), `${name} 包内 ${file} 与源码不一致`)
  }

  const { packages } = JSON.parse(lock)
  const installed = {}
  for (const [path, entry] of Object.entries(packages)) {
    if (!path || entry.dev) {
      continue
    }
    const manifest = join(directory, path, 'package.json')
    if (entry.optional && !lstatSync(manifest, { throwIfNoEntry: false })) {
      continue
    }
    assert.equal(readJson(manifest).version, entry.version, `${name} 依赖与锁文件不一致：${path}`)
    installed[path] = entry.version
  }
  return { packages, installed, lockSha256: sha256(lock) }
}

function checkGlibcLibrary(path) {
  const binary = readFileSync(path)
  assert.ok(binary.length >= 64 && binary.subarray(0, 6).equals(Buffer.from([0x7F, 0x45, 0x4C, 0x46, 2, 1]))
    && binary.readUInt16LE(16) === 3 && binary.readUInt16LE(18) === 62
    && binary.includes('libc.so.6\0') && binary.includes('GLIBC_2.'), `需要 Linux x64 glibc 动态库：${path}`)
}

function checkSharp(directory, { packages, installed }) {
  for (const path of [sharpAddon, sharpVips]) {
    assert.ok(installed[path], `缺少维护包原生依赖：${path}`)
    const { os, cpu, libc } = packages[path]
    assert.deepEqual({ os, cpu, libc }, { os: ['linux'], cpu: ['x64'], libc: ['glibc'] }, `维护包锁定平台错误：${path}`)
  }
  checkGlibcLibrary(join(directory, sharpAddon, 'lib', `sharp-${sharpPlatform}-${installed[sharpAddon]}.node`))
  const vipsDirectory = join(directory, sharpVips, 'lib')
  const vips = readdirSync(vipsDirectory).find(file => /^libvips-cpp\.so\.\d+(?:\.\d+)*$/.test(file))
  assert.ok(vips, '缺少维护包原生库 libvips-cpp')
  checkGlibcLibrary(join(vipsDirectory, vips))
  return { platform: `${sharpPlatform}-glibc`, sharp: installed['node_modules/sharp'], addon: installed[sharpAddon], libvipsPackage: installed[sharpVips], library: vips }
}

export function inspectArtifact({ archive, directory, runtime, name, type, env }) {
  execFileSync('unzip', ['-q', archive, '-d', directory], { env, stdio: 'inherit' })
  const { packages, installed, lockSha256 } = checkLockedDependencies(directory, runtime, name)
  const entry = join(directory, 'index.js')
  const node = args => execFileSync(process.execPath, args, { cwd: directory, env, stdio: 'inherit' })
  let entrypoint = 'index.main'
  if (type === 'HTTP') {
    const path = join(directory, 'scf_bootstrap')
    const bootstrap = readFileSync(path, 'utf8')
    assert.equal(lstatSync(path).mode & 0o777, 0o755, 'SCF ZIP 根目录 scf_bootstrap 需要保留 0755 权限')
    assert.equal(bootstrap, readFileSync(join(runtime, 'scf_bootstrap'), 'utf8'), 'SCF 启动文件与源码不一致')
    assert.ok(bootstrap.startsWith('#!/bin/bash\n') && bootstrap.endsWith('\n') && !bootstrap.includes('\r')
      && bootstrap.includes(node24Path) && bootstrap.includes('/index.js'), 'SCF 启动文件应使用 LF 和 Node.js 24.11 的绝对路径启动 index.js')
    node(['--check', entry])
    entrypoint = 'scf_bootstrap'
  }
  else {
    const probe = 'require("node:assert/strict").equal(typeof require(process.argv[1]).main, "function")'
    node(['--permission', `--allow-fs-read=${directory}`, '--input-type=commonjs', '-e', probe, entry])
  }
  let native
  if (name === 'precision_maintenance') {
    for (const file of ['maintenance.mjs', 'sanitize.mjs']) {
      node(['--check', file])
    }
    native = checkSharp(directory, { packages, installed })
  }

  const bytes = readFileSync(archive)
  const dependencies = Object.fromEntries(Object.keys(packages[''].dependencies).map(name => [name, installed[`node_modules/${name}`]]))
  return {
    name,
    type,
    entrypoint,
    bytes: bytes.length,
    sha256: sha256(bytes),
    lockSha256,
    lockedPackages: Object.keys(installed).length,
    dependencies,
    ...(native && { native }),
  }
}
