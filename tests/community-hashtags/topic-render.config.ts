import { defineConfig } from 'weapp-vite'

export default defineConfig({
  weapp: { srcRoot: 'src', autoRoutes: true },
  plugins: [{
    name: 'fixture-topic-binding',
    enforce: 'pre',
    transform(code, id) {
      if (id.endsWith('/src/app.vue')) {
        return code.replace('<script setup lang="ts">', `<script setup lang="ts">
import { installTopicFixture } from '../tests/community-hashtags/topic-host-fixture'
installTopicFixture(__topicFixture)
`)
      }
    },
  }],
})
