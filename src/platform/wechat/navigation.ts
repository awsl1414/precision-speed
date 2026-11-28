import type { AutoRouteEntry } from 'weapp-vite/auto-routes'

export const tabPaths = {
  speed: 'pages/index/index',
  ranking: 'pages/ranking/index',
  community: 'pages/community/index',
  about: 'pages/about/index',
} as const satisfies Record<string, AutoRouteEntry>

type Tab = keyof typeof tabPaths
export type TabPagePath = typeof tabPaths[Tab]

export const tabBarItems = [
  {
    pagePath: tabPaths.speed,
    text: '测速',
    iconPath: 'assets/shell/speed.png',
    selectedIconPath: 'assets/shell/speed-selected.png',
  },
  {
    pagePath: tabPaths.ranking,
    text: '排行',
    iconPath: 'assets/shell/ranking.png',
    selectedIconPath: 'assets/shell/ranking-selected.png',
  },
  {
    pagePath: tabPaths.community,
    text: '社区',
    iconPath: 'assets/shell/community.png',
    selectedIconPath: 'assets/shell/community-selected.png',
  },
  {
    pagePath: tabPaths.about,
    text: '说明',
    iconPath: 'assets/shell/about.png',
    selectedIconPath: 'assets/shell/about-selected.png',
  },
] as const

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
  const selected = tabBarItems.find(item => item.pagePath === page?.route)?.pagePath
  if (selected) {
    page?.getTabBar?.(tabBar => tabBar.setData({ selected, covered }))
  }
}
