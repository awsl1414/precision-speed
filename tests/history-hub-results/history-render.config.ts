import { defineConfig } from 'weapp-vite'
import { weappSubPackages } from '../../weapp-subpackages'

export default defineConfig({
  // 分包根与主配置同源；漏掉后夹具构建不会产出分包页面。
  weapp: { srcRoot: 'src', autoRoutes: true, subPackages: weappSubPackages },
  plugins: [{
    name: 'fixture-history-binding',
    enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/app.vue')) {
        return code.replace('<script setup lang="ts">', `<script setup lang="ts">
import { installHistoryFixture } from '../tests/history-hub-results/history-host-fixture'
installHistoryFixture(__historyFixture)
`)
      }
    },
  }],
})
