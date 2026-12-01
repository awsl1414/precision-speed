import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import fs, { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { findPackageJSON } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
// 该测试直接验证已安装的 CLI 补丁，不需要小程序运行时或 Vitest。
// eslint-disable-next-line test/no-import-node-test
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

// 从 weapp-vite 解析传递依赖，确保测试与 wv 使用的是同一份补丁。
const manifest = findPackageJSON('weapp-ide-cli', import.meta.resolve('weapp-vite'))
const { assertWechatDevtoolsHost, assertWechatDevtoolsPort, bootstrapWechatDevtoolsSettings, detectWechatDevtoolsServicePort, resolveWechatDevtoolsTarget, withWechatDevtoolsSelection } = await import(pathToFileURL(join(dirname(manifest), 'dist/index.js')).href)
const communityPackage = { name: 'wechat-devtools', version: '2.02.2609250', versionType: 0 }

async function fixture(t, metadata = communityPackage) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'wechat-devtools-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const cliPath = join(root, 'bin/wechat-devtools-cli')
  const appPath = join(root, 'resources/app.asar')
  const executable = join(root, 'electron/electron')
  const packagePath = join(`${appPath}.unpacked`, 'package.json')
  const nodeLauncher = join(root, 'bin/node')
  const guiLauncher = join(root, 'bin/wechat-devtools')
  for (const file of [cliPath, executable, nodeLauncher, guiLauncher]) {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, '', { mode: 0o755 })
  }
  const cliEntry = join(`${appPath}.unpacked`, 'js/common/cli/index.js')
  await mkdir(dirname(cliEntry), { recursive: true })
  await writeFile(cliEntry, '')
  await writeFile(packagePath, JSON.stringify(metadata))
  await writeArchive(appPath)
  return { root, cliPath, appPath, executable, nodeLauncher, guiLauncher, packagePath }
}

// 社区版在 ASAR 索引中登记 package.json，元数据内容存放在 unpacked 目录。
async function writeArchive(appPath, packedMetadata) {
  const body = packedMetadata && Buffer.from(JSON.stringify(packedMetadata))
  const entry = body ? { size: body.length, offset: '0' } : { unpacked: true }
  const index = Buffer.from(JSON.stringify({ files: { 'package.json': entry } }))
  const paddedSize = Math.ceil(index.length / 4) * 4
  const header = Buffer.alloc(16 + paddedSize)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(paddedSize + 8, 4)
  header.writeUInt32LE(paddedSize + 4, 8)
  header.writeUInt32LE(index.length, 12)
  index.copy(header, 16)
  await writeFile(appPath, body ? Buffer.concat([header, body]) : header)
}

function inspect(cliPath, options) {
  return resolveWechatDevtoolsTarget({ cliPath, platform: 'linux', requireOfficialLatest: false, ...options })
}

const linuxOnly = { skip: process.platform !== 'linux' }

test('Linux 社区版的直接入口和软链接识别到同一安装', linuxOnly, async (t) => {
  const { root, cliPath, appPath } = await fixture(t)
  const link = join(root, 'alias')
  await symlink(cliPath, link)
  const direct = await inspect(cliPath)
  const linked = await inspect(link)
  assert.equal(direct.cliPath, cliPath)
  assert.equal(direct.appPath, appPath)
  assert.equal(direct.version, communityPackage.version)
  assert.equal(direct.channel, 'stable')
  assert.deepEqual(linked, direct)
})

test('Arch 系统入口保留启动路径并与直接入口共享安装 ID', linuxOnly, async (t) => {
  const { root, cliPath, appPath } = await fixture(t)
  const wrapper = '/usr/bin/wechat-devtools-cli'
  const originalRealpath = fs.realpath
  // 只映射系统布局的两个入口，不依赖本机安装，也不写入系统目录。
  t.mock.method(fs, 'realpath', async (file, ...args) => {
    if (file === wrapper) {
      return wrapper
    }
    if (file === '/opt/wechat-devtools-linux') {
      return root
    }
    return originalRealpath(file, ...args)
  })
  const originalStat = fs.stat
  t.mock.method(fs, 'stat', (file, ...args) => originalStat(file === wrapper ? cliPath : file, ...args))
  const originalAccess = fs.access
  t.mock.method(fs, 'access', (file, ...args) => originalAccess(file === wrapper ? cliPath : file, ...args))
  const system = await inspect(wrapper)
  const direct = await inspect(cliPath)
  assert.equal(system.cliPath, wrapper)
  assert.equal(system.appPath, appPath)
  assert.deepEqual(system, { ...direct, cliPath: wrapper })
})

test('Linux 社区版布局缺少 Electron 或 ASAR 时拒绝识别', linuxOnly, async (t) => {
  const withoutElectron = await fixture(t)
  const withoutArchive = await fixture(t)
  await rm(withoutElectron.executable)
  await rm(withoutArchive.appPath)
  for (const candidate of [withoutElectron, withoutArchive]) {
    await assert.rejects(inspect(candidate.cliPath), /Cannot identify the selected WeChat DevTools installation/)
  }
})

test('Linux 社区版布局不接受无关应用或指向另一安装的归档', linuxOnly, async (t) => {
  const unrelated = await fixture(t, { ...communityPackage, name: 'other-app' })
  await assert.rejects(inspect(unrelated.cliPath), { code: 'WECHAT_DEVTOOLS_UNRELATED_APPLICATION' })

  const candidate = await fixture(t)
  const other = await fixture(t)
  await rm(candidate.appPath)
  await symlink(other.appPath, candidate.appPath)
  await assert.rejects(inspect(candidate.cliPath), /Cannot identify the selected WeChat DevTools installation/)
})

test('保留相邻资源目录的安装识别，社区版名称不扩展到其他布局', linuxOnly, async (t) => {
  const { root } = await fixture(t)
  const cliPath = join(root, 'cli.bat')
  const appPath = join(root, 'package.nw')
  await writeFile(cliPath, '')
  await mkdir(appPath)
  const packagePath = join(appPath, 'package.json')
  // 去掉优先级更高的 ASAR，单独验证原有 Windows package.nw 布局。
  await rm(join(root, 'resources/app.asar'))
  await writeFile(packagePath, JSON.stringify({ ...communityPackage, name: 'wechatdevtools' }))
  assert.equal((await inspect(cliPath, { platform: 'win32' })).appPath, appPath)
  await writeFile(packagePath, JSON.stringify(communityPackage))
  await assert.rejects(inspect(cliPath, { platform: 'win32' }), { code: 'WECHAT_DEVTOOLS_UNRELATED_APPLICATION' })
})

test('社区版的 Electron 用户目录遵循 XDG_CONFIG_HOME', linuxOnly, async (t) => {
  const { root, cliPath } = await fixture(t)
  const homeDir = join(root, 'home')
  const xdgConfigHome = join(root, 'xdg')
  const original = process.env.XDG_CONFIG_HOME
  function setConfigHome(value) {
    if (value === undefined) {
      delete process.env.XDG_CONFIG_HOME
    }
    else {
      process.env.XDG_CONFIG_HOME = value
    }
  }
  t.after(() => setConfigHome(original))
  for (const [xdg, expected] of [[undefined, join(homeDir, '.config')], ['', join(homeDir, '.config')], [xdgConfigHome, xdgConfigHome]]) {
    setConfigHome(xdg)
    assert.equal((await inspect(cliPath, { homeDir })).profileDir, join(expected, communityPackage.name))
  }
})

test('社区版拒绝将不安全的包名用作用户目录', linuxOnly, async (t) => {
  const { cliPath } = await fixture(t, { ...communityPackage, name: '../other', productName: 'wechatdevtools' })
  await assert.rejects(inspect(cliPath), /Invalid Linux WeChat DevTools package name/)
})

test('社区版拒绝不可执行或缺失的启动依赖及跨安装链接', linuxOnly, async (t) => {
  const missing = await fixture(t)
  await rm(missing.nodeLauncher)
  const nonExecutable = await fixture(t)
  await chmod(nonExecutable.executable, 0o644)
  const linked = await fixture(t)
  const other = await fixture(t)
  await rm(linked.executable)
  await symlink(other.executable, linked.executable)
  const linkedMetadata = await fixture(t)
  await rm(linkedMetadata.packagePath)
  await symlink(other.packagePath, linkedMetadata.packagePath)
  for (const candidate of [missing, nonExecutable, linked, linkedMetadata]) {
    await assert.rejects(inspect(candidate.cliPath), /Cannot identify the selected WeChat DevTools installation/)
  }
})

// 2.02.2609250_2-2 的 bin/wechat-devtools 指向 /usr/bin，不能因此拒绝整个安装。
test('社区版接受指向安装目录外的 GUI 启动脚本', linuxOnly, async (t) => {
  const { root, cliPath, guiLauncher } = await fixture(t)
  await rm(guiLauncher)
  await writeFile(join(root, 'usr-bin-wechat-devtools'), '', { mode: 0o755 })
  await symlink(join(root, 'usr-bin-wechat-devtools'), guiLauncher)
  assert.equal((await inspect(cliPath)).appPath, join(root, 'resources/app.asar'))
})

test('社区版不使用归档内与 CLI 侧车文件不同的元数据', linuxOnly, async (t) => {
  const { cliPath, appPath } = await fixture(t)
  await writeArchive(appPath, { ...communityPackage, version: '9.9.9' })
  await assert.rejects(inspect(cliPath), /requires unpacked package metadata/)
})

test('社区版仅读取 Electron 用户目录内的 SingletonLock', linuxOnly, async (t) => {
  const { root, cliPath } = await fixture(t)
  const profileDir = join(root, 'xdg', communityPackage.name)
  await mkdir(profileDir, { recursive: true })
  const target = { ...await inspect(cliPath), profileDir }
  const lockOwner = `host-${process.pid}`
  await symlink(lockOwner, join(dirname(profileDir), 'SingletonLock'))
  await assertWechatDevtoolsHost(target)
  await symlink(lockOwner, join(profileDir, 'SingletonLock'))
  await assert.rejects(assertWechatDevtoolsHost(target), { code: 'WECHAT_DEVTOOLS_HOST_IDENTITY_MISMATCH' })
})

test('社区版从已选安装的 app 目录读取服务端口设置', linuxOnly, async (t) => {
  const { root, cliPath } = await fixture(t)
  const profileDir = join(root, 'xdg', communityPackage.name)
  const settingsDir = join(profileDir, 'app', 'WeappLocalData')
  await mkdir(settingsDir, { recursive: true })
  const hash = createHash('md5').update('reduxPersist:settings').digest('hex')
  await writeFile(join(settingsDir, `ls_${hash}.json`), JSON.stringify({ security: { enableServicePort: false, port: 12345 } }))
  const target = { ...await inspect(cliPath), profileDir }
  const projectPath = join(root, 'project')
  const projectHash = createHash('md5').update(`project2_${projectPath}`).digest('hex')
  const projectFile = join(settingsDir, `ls_${projectHash}.json`)
  const project = JSON.stringify({ projectid: projectPath, projectpath: projectPath, appid: 'test', attr: { setting: {} }, isTrusted: false })
  await writeFile(projectFile, project)
  const bootstrapped = await withWechatDevtoolsSelection({ target }, () => bootstrapWechatDevtoolsSettings({ projectPath, trustProject: true }))
  for (const settings of [await detectWechatDevtoolsServicePort({ target }), bootstrapped]) {
    assert.equal(settings.servicePort, 12345)
    assert.equal(settings.servicePortEnabled, false)
  }
  assert.equal(bootstrapped.trustedProjectCount, 0)
  assert.equal(await readFile(projectFile, 'utf8'), project)
})

test('社区版拒绝不属于所选安装的监听进程', linuxOnly, async (t) => {
  if (spawnSync('lsof', ['-v']).error?.code === 'ENOENT') {
    t.skip('需要 lsof 检查真实监听进程')
    return
  }
  const { cliPath } = await fixture(t)
  const server = createServer().listen(0, '127.0.0.1')
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  await once(server, 'listening')
  const { port } = server.address()
  const target = await inspect(cliPath)
  await assert.rejects(assertWechatDevtoolsPort(target, port), {
    code: 'WECHAT_DEVTOOLS_HOST_IDENTITY_MISMATCH',
    message: /belongs to a different installation/,
  })
})
