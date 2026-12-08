import { resolve } from 'node:path'
import process from 'node:process'
import vueDevTools from 'vite-plugin-vue-devtools'
import { defineConfig } from 'weapp-vite'
import { weappSubPackages } from './weapp-subpackages'

export default defineConfig(() => ({
  // 逻辑层直接输出 ES2019：压缩后由开发者工具原样上传，不再走 IDE 的 ES6→ES5 转换。
  // 该转换会把 async/await 展开成 regenerator helper，实测把主包从 0.76 MB 抬到 1.5 MB；
  // 关闭 IDE 的 ES6 转 ES5（project.config.json 的 setting.es6=false）后，`?.`/`??` 必须在构建期降级，否则上传报 Unexpected token。
  build: {
    minify: true,
    target: 'es2019',
  },
  weapp: {
    srcRoot: 'src',
    autoRoutes: true,
    // 分包根目录只登记非首屏页面。tabBar 的 `pages/index`、`pages/ranking`、
    // `pages/community/index`、`pages/about` 与首屏邻近的 `pages/network-info` 必须留在主包：
    // 微信要求 tabBar 页面在主包，且主包页面无法反向引用分包页面。
    // 目录结构为 `src/<root>/pages/*.vue`，自动路由据此生成分包页面路径 `<root>/pages/*`。
    subPackages: weappSubPackages,
    // 开发期固定 classic，不用 `stateful-experimental`。
    // 未配置时 `wv dev` 读 `project.private.config.json` 的 `compileHotReLoad`（本机为 true）改用 stateful，
    // 而 stateful 会为每个分包各产出一份 `rolldown-runtime.js`，其 HMR 桥在加载时覆盖全局同名桥，
    // 分包的页面定义取不回来（`Component` 未被调用），表现为分包页面整页白屏且控制台无报错。
    // 生产构建不含这套运行时，故只有开发态受影响；新增分包页面后仍在 classic 下复验。
    hmr: {
      runtime: 'classic',
    },
    web: {
      vite: {
        devtools: { apply: 'serve', builtinDevTools: false },
        server: {
          watch: {
            ignored: ['**/.agents/**', '**/.claude/**', '**/.rulesync/**', '**/.tmp/**'],
          },
        },
        plugins: [
          {
            name: 'precision-speed:devtools-registry',
            apply: 'serve',
            configResolved({ root }) {
              process.env.DEVFRAME_INSTANCES_DIR = resolve(root, '.tmp/devframe-instances')
            },
          },
          vueDevTools(),
        ],
      },
    },
  },
}))
