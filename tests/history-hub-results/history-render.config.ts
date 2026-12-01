import { defineConfig } from 'weapp-vite'

export default defineConfig({
  weapp: { srcRoot: 'src', autoRoutes: true },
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
