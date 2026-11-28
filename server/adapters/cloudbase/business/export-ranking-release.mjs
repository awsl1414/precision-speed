import process from 'node:process'
import { buildRankingManifest, selectRankingRelease } from './ranking-release.ts'

if (process.argv.length !== 3) {
  process.stderr.write('用法：node server/adapters/cloudbase/business/export-ranking-release.mjs <revision>\n')
  process.exitCode = 1
}
else {
  try {
    const release = selectRankingRelease(process.argv[2])
    process.stdout.write(`${JSON.stringify({
      SCORE_CATALOG_REVISION: release.catalog.revision,
      VITE_PRECISION_SPEED_TEST_MANIFEST: JSON.stringify(buildRankingManifest(release)),
    }, null, 2)}\n`)
  }
  catch {
    process.stderr.write('排行发布登记无效或未收录\n')
    process.exitCode = 1
  }
}
