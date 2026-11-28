<script setup lang="ts">
import autoRoutes from 'weapp-vite/auto-routes'
import { tabBarItems, tabPaths } from './platform/wechat/navigation'

defineAppJson({
  pages: autoRoutes.pages,
  entryPagePath: tabPaths.speed,
  window: {
    navigationBarTitleText: '精准测速',
    navigationBarTextStyle: 'black',
    navigationStyle: 'custom',
    backgroundColor: '#F8FAFB',
  },
  tabBar: {
    custom: true,
    color: '#4D6573',
    selectedColor: '#00687D',
    backgroundColor: '#FFFFFF',
    borderStyle: 'white',
    list: [...tabBarItems],
  },
  style: 'v2',
  componentFramework: 'glass-easel',
  sitemapLocation: 'sitemap.json',
})
</script>

<style>
@import './styles/theme.wxss';
</style>
