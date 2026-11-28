import { icebreaker } from '@icebreakers/eslint-config'
import { miniProgramRuntimeRecommended } from 'weapp-vite/eslint'

export default icebreaker({
  miniProgram: true,
  vue: true,
  ignores: ['CHANGELOG.md', 'README.md', '.codex/config.toml', '.turbo/**', 'dist/**', '.weapp-vite/**'],
}, miniProgramRuntimeRecommended)
