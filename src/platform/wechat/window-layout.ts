export interface WindowLayout {
  statusBarHeight: number
  navigationBarHeight: number
  headerRightInset: number
  bottomInset: number
}

export function readWindowLayout(): WindowLayout {
  const windowInfo = wx.getWindowInfo()
  const { safeArea, screenHeight, screenWidth, screenTop, windowHeight, windowWidth } = windowInfo
  const statusBarHeight = windowInfo.statusBarHeight ?? safeArea?.top ?? 0
  const capsule = wx.getMenuButtonBoundingClientRect()
  const hasCapsule = capsule
    && capsule.width > 0 && capsule.height > 0
    && capsule.left >= 0 && capsule.right > capsule.left && capsule.right <= screenWidth
    && capsule.top >= 0 && capsule.bottom > capsule.top && capsule.bottom <= screenHeight
  const windowBottom = Math.min(screenHeight, (screenTop || 0) + windowHeight)
  return {
    statusBarHeight,
    navigationBarHeight: hasCapsule ? capsule.height + 2 * Math.max(0, capsule.top - statusBarHeight) : 44,
    headerRightInset: hasCapsule ? screenWidth - capsule.left + 8 : Math.min(112, windowWidth / 3),
    bottomInset: safeArea?.bottom > 0 ? Math.max(0, windowBottom - safeArea.bottom) : 0,
  }
}
