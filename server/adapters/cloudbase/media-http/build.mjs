import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const runtime = fileURLToPath(new URL('./runtime/', import.meta.url))
const output = resolve(process.argv[2] ?? fileURLToPath(new URL('../dist/', import.meta.url)))
const archive = 'precision_media_http.zip'
const archiveTimestamp = new Date('2000-01-01T00:00:00Z')
const runtimeDependencies = new Set(['@cloudbase/node-sdk', 'cos-nodejs-sdk-v5'])

async function buildPackage() {
  mkdirSync(output, { recursive: true })
  const staging = mkdtempSync(join(output, '.media-http-'))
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
        lib: { entry: join(runtime, 'main.mts'), formats: ['es'], fileName: () => 'index.js' },
        rolldownOptions: { platform: 'node', external: id => isBuiltin(id) || runtimeDependencies.has(id) },
      },
    })
    for (const file of ['package.json', 'package-lock.json', 'scf_bootstrap']) {
      copyFileSync(join(runtime, file), join(packageDirectory, file))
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
    ], { cwd: packageDirectory, stdio: 'inherit' })

    const files = readdirSync(packageDirectory, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => join(entry.parentPath, entry.name).slice(packageDirectory.length + 1))
      .sort()
    for (const file of files) {
      const path = join(packageDirectory, file)
      chmodSync(path, file === 'scf_bootstrap' ? 0o755 : 0o644)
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
  process.stderr.write(`${error}\n`)
  process.exitCode = 1
})
