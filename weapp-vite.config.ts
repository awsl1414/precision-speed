import { resolve } from 'node:path'
import process from 'node:process'
import vueDevTools from 'vite-plugin-vue-devtools'
import { defineConfig } from 'weapp-vite'

export default defineConfig(() => ({
  weapp: {
    srcRoot: 'src',
    autoRoutes: true,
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
