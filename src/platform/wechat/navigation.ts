import type { AutoRouteEntry } from 'weapp-vite/auto-routes'
import { communityEnabled } from './community-env.ts'

// 社区关闭时路由仍在（`pages/community/*` 照常编译），只是没有入口可达，
// 因此 `tabPaths` 保持全量；只在底栏数组里剔除社区项。
export const tabPaths = {
  speed: 'pages/index/index',
  ranking: 'pages/ranking/index',
  community: 'pages/community/index',
  about: 'pages/about/index',
} as const satisfies Record<string, AutoRouteEntry>

type Tab = keyof typeof tabPaths
export type TabPagePath = typeof tabPaths[Tab]

const speedTab = {
  pagePath: tabPaths.speed,
  text: '测速',
  iconPath: 'assets/shell/speed.png',
  selectedIconPath: 'assets/shell/speed-selected.png',
} as const

const rankingTab = {
  pagePath: tabPaths.ranking,
  text: '排行',
  iconPath: 'assets/shell/ranking.png',
  selectedIconPath: 'assets/shell/ranking-selected.png',
} as const

const communityTab = {
  pagePath: tabPaths.community,
  text: '社区',
  iconPath: 'assets/shell/community.png',
  selectedIconPath: 'assets/shell/community-selected.png',
} as const

const aboutTab = {
  pagePath: tabPaths.about,
  text: '说明',
  iconPath: 'assets/shell/about.png',
  selectedIconPath: 'assets/shell/about-selected.png',
} as const

// 用展开而不是 `filter`：微信的 `tabBar.list` 是 2–5 项的元组类型，`filter` 会把它放宽成普通数组，
// `defineAppJson` 就不再接受。条件项显式标成「零或一个元素」的元组，两种开关下长度都固定（4 或 3）。
// 纯函数不读模块状态，开关的两个方向都能用固定输入直接验证。
export function tabBarItemsFor(withCommunity: boolean) {
  const communityEntry: readonly [typeof communityTab] | readonly [] = withCommunity ? [communityTab] : []
  return [
    speedTab,
    rankingTab,
    ...communityEntry,
    aboutTab,
  ] as const
}

// 底栏的唯一来源：app.json 的 tabBar.list 与自定义底栏都从这里取，不另写一份。
export const tabBarItems = tabBarItemsFor(communityEnabled)

type TabBarItem = typeof tabBarItems[number]

// 底栏实际能承载的页面：社区关闭时不含社区页，选中态与点击回调都只在这组路径里取值。
export type TabBarPagePath = TabBarItem['pagePath']

interface PageTarget {
  path: Exclude<AutoRouteEntry, TabPagePath>
  query?: Record<string, string>
}

type AboutTarget = 'signal-strength'
let aboutRequest: { target: AboutTarget } | undefined

export async function selectTab(tab: Tab | TabPagePath): Promise<void> {
  const path = tabPaths[tab as Tab] ?? tab
  await wx.switchTab({ url: `/${path}` })
}

export async function openPage(target: PageTarget): Promise<void> {
  const query = Object.entries(target.query ?? {})
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&')
  await wx.navigateTo({ url: `/${target.path}${query ? `?${query}` : ''}` })
}

export async function goBack(fallbackTab: Tab): Promise<void> {
  if (getCurrentPages().length > 1) {
    await wx.navigateBack({ delta: 1 })
    return
  }
  await selectTab(fallbackTab)
}

export async function openSignalHelp(): Promise<void> {
  const request = { target: 'signal-strength' } as const
  aboutRequest = request
  try {
    await selectTab('about')
  }
  catch (error) {
    if (aboutRequest === request) {
      aboutRequest = undefined
    }
    throw error
  }
}

export function takeAboutTarget(): AboutTarget | undefined {
  const target = aboutRequest?.target
  aboutRequest = undefined
  return target
}

export function syncTabBar(covered = false): void {
  const pages = getCurrentPages()
  const page = pages[pages.length - 1]
  const selected: TabBarPagePath | undefined = tabBarItems.find(item => item.pagePath === page?.route)?.pagePath
  if (selected) {
    page?.getTabBar?.(tabBar => tabBar.setData({ selected, covered }))
  }
}
