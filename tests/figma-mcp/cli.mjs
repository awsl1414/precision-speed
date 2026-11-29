import process from 'node:process'
import { run } from '../../scripts/serve-figma-mcp.mjs'

try {
  await run(process.argv[2], JSON.parse(process.env.FIGMA_TEST_CONFIG))
}
catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
