import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { inspectArtifact } from './preflight.mjs'

const root = fileURLToPath(new URL('./', import.meta.url))
const runtime = 'Nodejs24.11'
const functionRoot = './functions'
const maintenanceTimeout = 60
const maintenanceTimeoutMs = String(maintenanceTimeout * 1000)
const functions = [
  { source: 'business', name: 'precision_business', type: 'Event', timeout: 30, memorySize: 256 },
  { source: 'media-http', name: 'precision_media_http', type: 'HTTP', timeout: 15, memorySize: 256 },
  { source: 'media-maintenance', name: 'precision_maintenance', type: 'Event', timeout: maintenanceTimeout, memorySize: 1024 },
]

function readTarget() {
  const { values } = parseArgs({ options: {
    'app-id': { type: 'string' },
    'env-id': { type: 'string' },
    'region': { type: 'string' },
    'out': { type: 'string' },
  } })
  const { 'app-id': appId, 'env-id': envId, region, out } = values
  if (!appId || !/^wx[\da-f]{16}$/.test(appId)) {
    throw new Error('请显式传入有效的 --app-id')
  }
  if (!envId || !/^[a-z][a-z0-9-]+$/.test(envId)) {
    throw new Error('请显式传入有效的 --env-id')
  }
  if (!region || !/^[a-z]{2}(?:-[a-z0-9]+)+$/.test(region)) {
    throw new Error('请显式传入有效的 --region')
  }
  if (!out || out.trim() !== out) {
    throw new Error('请通过 --out 指定新的交付目录')
  }
  const output = resolve(out)
  if (lstatSync(output, { throwIfNoEntry: false }) || !statSync(dirname(output), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('--out 目录必须尚不存在，且其上级必须是现有目录')
  }
  return { appId, envId, region, output: join(realpathSync(dirname(output)), basename(output)) }
}

function writeConfiguration(directory, { appId, envId, region }) {
  const cloudbase = {
    envId,
    region,
    functionRoot,
    functions: functions.map(({ name, type, timeout, memorySize }) => ({
      name,
      type,
      runtime,
      timeout,
      memorySize,
      ...(type === 'Event' ? { handler: 'index.main' } : { public: false }),
      installDependency: false,
      triggers: [],
    })),
  }
  const shared = { CLOUDBASE_ENV: envId }
  const media = { COS_BUCKET: null, COS_REGION: null, MEDIA_ORIGIN: null }
  const configuration = {
    precision_business: {
      ...shared,
      PRECISION_WX_APPID: appId,
      ALLOW_WX_DEVTOOLS: 'false',
      SCORE_CATALOG_REVISION: 'precision-speed-empty-v1',
      IDENTITY_HASH_KEY: null,
      CURSOR_SIGNING_KEY: null,
      WX_APP_SECRET: null,
      ...media,
    },
    precision_media_http: {
      ...shared,
      WX_APPID: appId,
      WX_CALLBACK_TOKEN: null,
      WX_CALLBACK_AES_KEY: null,
      MEDIA_HTTP_SECRET_ID: null,
      MEDIA_HTTP_SECRET_KEY: null,
      ...media,
    },
    precision_maintenance: {
      ...shared,
      WX_APPID: appId,
      WX_APP_SECRET: null,
      ...media,
      MEDIA_REVIEW_ROLE_ARN: null,
      MEDIA_FUNCTION_TIMEOUT_MS: maintenanceTimeoutMs,
      MEDIA_FUNCTION_RESERVE_MS: '3000',
      MEDIA_REVIEW_LEASE_MS: maintenanceTimeoutMs,
      MEDIA_OBJECT_LEASE_MS: maintenanceTimeoutMs,
      MEDIA_INSPECTION_EXCLUSIVE_BUCKET: null,
      MEDIA_INSPECTION_EXCLUSIVE_PREFIXES: null,
    },
  }
  writeJson(directory, 'cloudbaserc.example.json', cloudbase)
  writeJson(directory, 'function-env.example.json', configuration)
  writeJson(directory, 'mini-program-env.example.json', {
    VITE_PRECISION_CLOUD_ENV: envId,
    VITE_PRECISION_COMMUNITY_IMAGE_ORIGIN: null,
    VITE_PRECISION_COMMUNITY_UPLOAD_ORIGIN: null,
    VITE_PRECISION_AD_SPEED_TEST: null,
    VITE_PRECISION_AD_RANKING: null,
    VITE_PRECISION_AD_COMMUNITY: null,
    VITE_PRECISION_AD_TOPIC: null,
    VITE_PRECISION_AD_PUBLIC_POST: null,
    VITE_PRECISION_AD_HISTORY: null,
    VITE_PRECISION_AD_ABOUT: null,
    VITE_PRECISION_NETWORK_INFO_PUBLIC_IP: null,
  })
}

function writeJson(directory, name, value) {
  writeFileSync(join(directory, name), `${JSON.stringify(value, null, 2)}\n`)
}

function release() {
  if (process.version !== 'v24.11.1') {
    throw new Error('云交付须使用实际 Node.js 24.11.1')
  }
  const target = readTarget()
  const staging = mkdtempSync(join(dirname(target.output), '.cloudbase-release-'))
  try {
    const workspace = join(staging, 'build')
    const delivery = join(staging, 'delivery')
    const env = {
      PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      npm_config_cache: join(staging, 'npm-cache'),
      npm_config_update_notifier: 'false',
      TZ: 'UTC',
    }
    mkdirSync(join(delivery, functionRoot), { recursive: true })
    const artifacts = functions.map(({ source, name, type }) => {
      const component = join(root, source)
      execFileSync(process.execPath, [join(component, 'build.mjs'), workspace], { env, stdio: 'inherit' })
      const filename = `${name}.zip`
      const archive = join(delivery, filename)
      const directory = join(delivery, functionRoot, name)
      renameSync(join(workspace, filename), archive)
      return { filename, ...inspectArtifact({ archive, directory, runtime: join(component, 'runtime'), name, type, env }) }
    })
    writeConfiguration(delivery, target)
    writeJson(delivery, 'preflight.json', { scope: 'local', node: process.version, runtime, artifacts })
    renameSync(delivery, target.output)
    process.stdout.write(`${join(target.output, 'preflight.json')}\n`)
  }
  finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

try {
  release()
}
catch (error) {
  process.stderr.write(`CloudBase 本地交付预检失败：${error.message}\n`)
  process.exitCode = 1
}
