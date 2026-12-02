import type { TabBarPagePath } from '../platform/wechat/navigation'
import { selectTab, tabBarItems } from '../platform/wechat/navigation'
import { readWindowLayout } from '../platform/wechat/window-layout'

Component({
  data: {
    items: tabBarItems,
    selected: '' as TabBarPagePath | '',
    covered: false,
    bottomInset: 0,
  },
  lifetimes: {
    attached() {
      this.setData({ bottomInset: readWindowLayout().bottomInset })
    },
  },
  pageLifetimes: {
    resize() {
      this.setData({ bottomInset: readWindowLayout().bottomInset })
    },
  },
  methods: {
    async onTabTap(event: WechatMiniprogram.BaseEvent<object, { tab: TabBarPagePath }>) {
      const { tab } = event.currentTarget.dataset
      if (this.data.covered || this.data.selected === tab) {
        return
      }
      try {
        await selectTab(tab)
      }
      catch {
        wx.showToast({ title: '切换页面失败，请重试', icon: 'none' })
      }
    },
  },
})
