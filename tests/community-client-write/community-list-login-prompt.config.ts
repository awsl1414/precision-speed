import { defineConfig } from 'weapp-vite'
import { weappSubPackages } from '../../weapp-subpackages'

export default defineConfig({
  // 分包根与主配置同源；漏掉后夹具构建不会产出社区分包页面。
  weapp: { srcRoot: 'src', autoRoutes: true, subPackages: weappSubPackages },
  plugins: [{
    name: 'fixture-community-list-sources',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/src/features/community-author/sources.ts')) {
        return undefined
      }
      // 只替换装配结论：页面代码、gate、身份订阅、底栏同步都走真实实现，
      // 替换的只是「后端从哪来」，与详情页、话题页夹具同一手法。
      const replaced = code.replace(
        'export const communitySources = createCommunitySources(hubCommunityRuntime)',
        `export const communitySources: CommunitySources = (__communityListHost as { sources: CommunitySources }).sources`,
      )
      return replaced === code ? undefined : replaced
    },
  }],
})
