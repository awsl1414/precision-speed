import { icebreaker } from '@icebreakers/eslint-config'
import { miniProgramRuntimeRecommended } from 'weapp-vite/eslint'

/**
 * 本仓用 `node --test` 跑测试，测试文件写 `import { test } from 'node:test'`（见 AGENTS.md）。
 *
 * `@icebreakers/eslint-config` 默认打开了 `@vitest/eslint-plugin` 的一组规则。其中两条带
 * autofix：`test/no-import-node-test` 把 `node:test` 的导入改写成 `vitest`，
 * `test/consistent-test-it` 把 `test(` 改写成 `it(`。本仓没有安装 vitest，被改写后测试文件
 * 在 `import('vitest')` 处抛 `ERR_MODULE_NOT_FOUND`——整组用例不是失败，是根本不再被收集，
 * 而 `node --test` 的汇总数字会静默变小。编辑器保存与 pi-lens 的自动修复都会触发这个改写，
 * 单纯 revert 挡不住：下一次写入又会被改回去。
 *
 * 因此对这组 vitest 规则一律关闭。若将来改用 vitest 跑测试，连同 AGENTS.md 的测试运行器
 * 约定一起改，不要只重新打开这些规则。
 */
const nodeTestRules = {
  'test/consistent-test-it': 'off',
  'test/no-import-node-test': 'off',
  'test/no-only-tests': 'off',
  'test/no-identical-title': 'off',
  'test/prefer-hooks-in-order': 'off',
  'test/prefer-lowercase-title': 'off',
}

export default icebreaker({
  miniProgram: true,
  vue: true,
  ignores: ['CHANGELOG.md', 'README.md', '.codex/config.toml', '.turbo/**', 'dist/**', '.weapp-vite/**'],
}, miniProgramRuntimeRecommended).append({
  name: 'precision-speed/node-test',
  files: ['tests/**/*.ts'],
  rules: nodeTestRules,
})
