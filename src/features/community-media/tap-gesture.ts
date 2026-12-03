/** 手指落点在抬起前允许的位移上限；超过即视为滑动或拖拽，不再当作点击。 */
export const tapSlopPx = 10

export interface TapPoint {
  readonly clientX: number
  readonly clientY: number
}

/**
 * 判断一次触摸序列是否只是点击。
 * 微信 swiper 在横向滑动结束后也会派发 tap，点击图片区返回必须靠位移判定区分滑动与点击，
 * 否则左右切图会顺带关掉预览。
 */
export function isTapGesture(start: TapPoint | undefined, end: TapPoint | undefined, slop = tapSlopPx): boolean {
  if (!start || !end) {
    return false
  }
  return Math.abs(end.clientX - start.clientX) <= slop && Math.abs(end.clientY - start.clientY) <= slop
}

/** 取触摸事件里的落点；缺少触点时返回 undefined，交给 `isTapGesture` 判定为不是点击。 */
export function tapPoint(touch: TapPoint | undefined): TapPoint | undefined {
  return touch ? { clientX: touch.clientX, clientY: touch.clientY } : undefined
}
