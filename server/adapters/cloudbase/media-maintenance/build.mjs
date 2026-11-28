import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { delimiter, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url))
const output = resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/', import.meta.url)))
const archive = 'precision_maintenance.zip'
const archiveTimestamp = new Date('2000-01-01T00:00:00Z')
const dependencies = new Set(['@cloudbase/node-sdk', 'cos-nodejs-sdk-v5', 'sharp'])

async function buildPackage() {
  if (process.version !== 'v24.11.1') {
    throw new Error('配图维护包须使用 Node.js 24.11.1 构建')
  }
  mkdirSync(output, { recursive: true })
  const staging = mkdtempSync(join(output, '.media-maintenance-'))
  const packageDirectory = join(staging, 'package')
  try {
    await build({
      configFile: false,
      envDir: false,
      publicDir: false,
      build: {
        outDir: packageDirectory,
        emptyOutDir: true,
        target: 'node24',
        minify: false,
        lib: {
          entry: { maintenance: join(runtime, 'main.mts'), sanitize: join(runtime, 'sanitize.mts') },
          formats: ['es'],
          fileName: (_format, name) => `${name}.mjs`,
        },
        rolldownOptions: {
          platform: 'node',
          external: id => isBuiltin(id) || dependencies.has(id),
          output: { chunkFileNames: 'chunks/[name]-[hash].mjs' },
        },
      },
    })
    for (const name of ['package.json', 'package-lock.json']) {
      copyFileSync(join(runtime, name), join(packageDirectory, name))
    }
    copyFileSync(join(runtime, 'index.cjs'), join(packageDirectory, 'index.js'))
    execFileSync('npm', [
      'ci',
      '--omit=dev',
      '--include=optional',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--no-bin-links',
      '--os=linux',
      '--cpu=x64',
      '--libc=glibc',
      '--registry=https://registry.npmjs.org',
      '--userconfig=/dev/null',
      `--globalconfig=${join(staging, 'global-npmrc')}`,
    ], {
      cwd: packageDirectory,
      env: { ...process.env, PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) },
      stdio: 'inherit',
    })

    const files = readdirSync(packageDirectory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(packageDirectory.length + 1))
      .sort()
    for (const file of files) {
      const path = join(packageDirectory, file)
      chmodSync(path, 0o644)
      utimesSync(path, archiveTimestamp, archiveTimestamp)
    }
    execFileSync('zip', ['-qX', join(staging, archive), '-@'], {
      cwd: packageDirectory,
      env: { ...process.env, TZ: 'UTC' },
      input: `${files.join('\n')}\n`,
    })
    const destination = join(output, archive)
    renameSync(join(staging, archive), destination)
    process.stdout.write(`${destination}\n`)
  }
  finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

void buildPackage().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : '配图维护构建失败'}\n`)
  process.exitCode = 1
})
