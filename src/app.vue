<script setup lang="ts">
import autoRoutes from 'weapp-vite/auto-routes'
import { onHide } from 'wevu'
import { ensureHubTrustedRuntime } from './platform/wechat/hub-runtime'
import { tabBarItems, tabPaths } from './platform/wechat/navigation'
import { speedTestHome } from './platform/wechat/speed-test-runtime'

onHide(speedTestHome.onAppHide)

// 真实入口：受信门控开启时才绑定历史与话题消费层；关闭时保持远端不可用。
ensureHubTrustedRuntime()

defineAppJson({
  pages: autoRoutes.pages,
  subPackages: autoRoutes.subPackages,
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
  // 每页 json 的 usingComponents 已按实际使用生成，组件按需注入不会漏载。
  // 开启后微信「代码质量」的「组件按需注入」检查通过，冷启动也不会预载其它页的组件。
  lazyCodeLoading: 'requiredComponents',
  sitemapLocation: 'sitemap.json',
})
</script>

<style>
@import './styles/theme.wxss';
</style>
