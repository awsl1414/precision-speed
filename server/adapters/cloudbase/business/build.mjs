import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url))
const output = resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/', import.meta.url)))
const functionName = 'precision_business'
const archive = `${functionName}.zip`
const archiveTimestamp = new Date('2000-01-01T00:00:00Z')

async function buildPackage() {
  mkdirSync(output, { recursive: true })
  const staging = mkdtempSync(join(output, '.business-'))
  const functionDirectory = join(staging, functionName)
  try {
    await build({
      configFile: false,
      envDir: false,
      publicDir: false,
      build: {
        outDir: functionDirectory,
        emptyOutDir: true,
        target: 'node24',
        minify: false,
        lib: { entry: join(runtime, 'main.mts'), formats: ['cjs'], fileName: () => 'index.js' },
        rolldownOptions: { platform: 'node', external: id => isBuiltin(id) || id === 'wx-server-sdk' || id === 'cos-nodejs-sdk-v5' },
      },
    })

    for (const file of ['package.json', 'package-lock.json']) {
      copyFileSync(join(runtime, file), join(functionDirectory, file))
    }
    execFileSync('npm', [
      'ci',
      '--omit=dev',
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
    ], { cwd: functionDirectory, stdio: 'inherit' })

    const files = readdirSync(functionDirectory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(functionDirectory.length + 1))
      .sort()
    for (const file of files) {
      const path = join(functionDirectory, file)
      chmodSync(path, 0o644)
      utimesSync(path, archiveTimestamp, archiveTimestamp)
    }
    execFileSync('zip', ['-qX', join(staging, archive), '-@'], {
      cwd: functionDirectory,
      env: { ...process.env, TZ: 'UTC' },
      input: `${files.join('\n')}\n`,
    })
    const outputFunction = join(output, functionName)
    rmSync(outputFunction, { recursive: true, force: true })
    renameSync(functionDirectory, outputFunction)
    const outputArchive = join(output, archive)
    renameSync(join(staging, archive), outputArchive)
    process.stdout.write(`${outputArchive}\n`)
  }
  finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

void buildPackage().catch((error) => {
  process.stderr.write(`${error}\n`)
  process.exitCode = 1
})
