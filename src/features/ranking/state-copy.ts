import type { BoardFailure, PublicBoardSnapshot } from './anonymous-board.ts'
import type { ComparisonSnapshot } from './anonymous-comparison.ts'

// 排行页的状态文案集中在纯函数里：页面只负责渲染，测试可以逐状态核对文案与动作，
// 不必启动宿主。文案基线来自 Figma「精准测速 · 正式设计」的排行帧（见 README）。

export interface ListNotice {
  readonly title: string
  readonly detail: string
  readonly retry: 'refresh' | 'more' | null
  readonly retryLabel: string
  readonly history: boolean
}

export interface EmptyCard {
  readonly title: string
  readonly detail: string
  readonly history: boolean
}

export interface BoardCopy {
  /** 首屏骨架占位：Figma 只在第一次取榜时铺三张占位卡。 */
  readonly skeleton: boolean
  /** 「暂无公开成绩」空态卡（居中图标 + 标题 + 说明 + 可选入口）。 */
  readonly empty: EmptyCard | null
  /** 列表状态卡（左文右按钮），覆盖加载失败、未配置、到期等分支。 */
  readonly notice: ListNotice | null
  /** 刷新失败但保留记录时的窄提示，位于标题下方、记录之上。 */
  readonly refreshNotice: string
}

type BoardStatus = PublicBoardSnapshot['status']

// 空态卡的说明句在两种本机状态下一句到底（T29 R2：三版并成 §11 44:251 的最短句）。
// 只有本机有可公开成绩时才给历史入口（Figma 12:6208），结构仍按 12:6208 的居中图标卡。
const EMPTY_LOCAL: EmptyCard = {
  title: '暂无公开成绩',
  detail: '用户主动公开的成绩会显示在这里。',
  history: true,
}

const EMPTY_NO_LOCAL: EmptyCard = {
  title: '暂无公开成绩',
  detail: '用户主动公开的成绩会显示在这里。',
  history: false,
}

const NOTHING: BoardCopy = { skeleton: false, empty: null, notice: null, refreshNotice: '' }

function failureTitle(failure: BoardFailure | null): Pick<ListNotice, 'title' | 'detail'> {
  return failure?.kind === 'clock'
    ? { title: '无法确认成绩是否到期', detail: '请检查设备时间。' }
    : { title: '近期测速记录加载失败', detail: '请稍后重试。' }
}

/**
 * 把榜单快照映射成页面结构。`rows` 是当前可展示的记录数，用来区分「空成功」和
 * 「记录全部到期」；`hasLocalRecord` 决定空态卡是否给出测速历史入口。
 */
export function boardCopy(input: {
  readonly status: BoardStatus
  readonly activity: PublicBoardSnapshot['activity']
  readonly failure: BoardFailure | null
  readonly failedAction: 'refresh' | 'more'
  readonly rows: number
  readonly hasLocalRecord: boolean
}): BoardCopy {
  const { status, activity, failure, failedAction, rows, hasLocalRecord } = input
  if (!rows && (status === 'idle' || status === 'loading')) {
    return { ...NOTHING, skeleton: true }
  }
  switch (status) {
    case 'empty':
      return activity && !rows
        ? NOTHING
        : { ...NOTHING, empty: hasLocalRecord ? EMPTY_LOCAL : EMPTY_NO_LOCAL }
    case 'unconfigured':
      // 门控关闭或配置不全时不发请求；重试不会改变结果，但入口按约定保留。
      return {
        ...NOTHING,
        notice: { title: '公开榜单暂不可用', detail: '', retry: 'refresh', retryLabel: '重试列表', history: false },
      }
    case 'failed':
      return {
        ...NOTHING,
        notice: { ...failureTitle(failure), retry: 'refresh', retryLabel: '重试列表', history: false },
      }
    case 'expired':
      return {
        ...NOTHING,
        notice: { title: '上次查询的成绩已到期', detail: '请刷新后重新查询。', retry: 'refresh', retryLabel: '重试列表', history: false },
      }
    case 'stale':
      if (!failure) {
        return NOTHING
      }
      return failedAction === 'more'
        // 更早记录失败仍保留已加载记录，重试入口放在记录下方（Figma 44:755）。
        ? {
            ...NOTHING,
            notice: { title: '更早记录加载失败', detail: '已加载的记录仍可查看。', retry: 'more', retryLabel: '重试加载', history: false },
          }
        // 整页刷新失败时刷新入口在页头，正文只留一条提示（Figma 12:14721）。
        : { ...NOTHING, refreshNotice: '刷新失败，已保留有效记录' }
    case 'ready':
      return rows || activity
        ? NOTHING
        : {
            ...NOTHING,
            notice: { title: '当前已加载的记录均已到期或不可展示', detail: '可继续加载更早记录。', retry: null, retryLabel: '', history: true },
          }
    default:
      return NOTHING
  }
}

export interface ComparisonCopy {
  /** 强调标题行（Figma 用独立字号），没有强调行时为空串。 */
  readonly headline: string
  readonly message: string
  /** 无任何成绩时的两行邀请文案；有值时按钮与它同行。 */
  readonly prompt: readonly string[]
  readonly action: 'measure' | 'retry' | 'request' | 'none'
  readonly requestLabel: string
}

/**
 * 「我的对比」卡片的文案与动作。`loading` 是首屏取榜中（Figma 12:6150 把这句提示
 * 放在卡片里），`noPublic` 表示公开榜单已确认为空，用于区分两种本机无成绩空态。
 */
export function comparisonCopy(state: ComparisonSnapshot, input: { readonly loading: boolean, readonly noPublic: boolean }): ComparisonCopy {
  const base = { headline: '', message: '', prompt: [] as readonly string[], action: 'none' as ComparisonCopy['action'], requestLabel: '' }
  if (input.loading) {
    return { ...base, message: '正在加载近期成绩和对比数据' }
  }
  const request = state.canSend
    ? { action: 'request' as const, requestLabel: state.status === 'failed' ? '重试对比' : state.result ? '重新比较' : '比较公开成绩' }
    : { action: 'none' as const, requestLabel: '' }
  if (state.retryAtMs !== null) {
    return { ...base, message: `查询过于频繁，请稍后重试。${state.result ? '下方为上次查询结果。' : '本机读数仍可查看。'}` }
  }
  switch (state.status) {
    case 'no-record':
      return input.noPublic
        ? { ...base, prompt: ['测一次，看看你的网速', '超过多少公开成绩'], action: 'measure' }
        : { ...base, message: '近 7 天暂无可对比的本机成绩', action: 'measure' }
    // 三种都是「没有可用的比较凭证」，都不发请求、都引导重新测速，但原因与文案各自独立：
    // registration 是成绩未保存到远端（没有溯源）；attribution 是溯源还在但凭证待确认或失效；
    // clock 是设备时间无法判断期限。它们不能互相冒充，也不能显示为「服务暂不可用」。
    case 'registration':
      return { ...base, message: '无法确认这条成绩的比较口径，请重新测速。', action: 'measure' }
    case 'attribution':
      return { ...base, message: '无法核实这条成绩是否已私存，或缺少有效的比较凭证。暂不能比较。', action: 'measure' }
    case 'transport':
      return { ...base, message: '比较服务暂不可用，本机读数仍可查看。' }
    case 'clock':
      return { ...base, message: '无法确认比较时限，请检查设备时间。', action: 'measure' }
    case 'history':
      // 历史读取失败没有可比较目标，因此单独给「重试对比」重新读一次本机历史。
      // 文案与测速历史页、发帖附件选择一致（T29 H1）：失败多可重试，故用「暂未」；
      // 「本机」不能省，本页与附件页同时存在远端成绩，去掉会被读成远端也读不到。
      return { ...base, message: '暂未读取本机测速历史', action: 'retry' }
    case 'loading':
      return { ...base, message: '正在查询对比…' }
    case 'insufficient':
      return { ...base, headline: '公开成绩样本不足', message: '至少 20 条可比成绩后显示百分比', ...request }
    case 'failed':
      return {
        ...base,
        headline: '对比暂不可用',
        message: state.result ? '下方为上次查询结果' : '本次实测值仍可查看',
        ...(state.canSend ? { action: 'request' as const, requestLabel: request.requestLabel } : {}),
      }
    default:
      return { ...base, ...request }
  }
}

/**
 * 行内撤回的四个可见阶段（Figma 02 区「已撤回本人成绩/撤回失败」与 11 区三帧）。
 * 撤回动作本身由 `own-withdrawals.ts` 的状态机驱动，文案只在这里维护一份，
 * 页面与测试都从这里取，避免同一句提示出现两种写法。
 */
export type WithdrawalStage = 'idle' | 'confirm' | 'busy' | 'changed' | 'unresolved'

export interface WithdrawalCopy {
  readonly title: string
  readonly description: string
  readonly confirm: string
  readonly close: string
}

export const withdrawalCopy: Record<Exclude<WithdrawalStage, 'idle'>, WithdrawalCopy> = {
  confirm: {
    title: '撤回公开成绩',
    description: '这条成绩将从近期记录和后续对比样本中移除。本机历史仍可查看。',
    confirm: '确认撤回',
    close: '取消',
  },
  busy: {
    title: '正在撤回公开',
    description: '这条成绩的撤回请求正在处理。',
    confirm: '撤回中…',
    close: '取消',
  },
  changed: {
    title: '公开记录已更新',
    description: '请刷新确认最新记录，再决定是否撤回。',
    confirm: '刷新记录',
    close: '取消',
  },
  unresolved: {
    title: '撤回结果待核对',
    description: '已保留当前记录。重试时会先核对公开状态。',
    confirm: '重试核对',
    close: '取消',
  },
}

/** 撤回失败仍保留在公开列表时的行内提示（Figma 12:6732）。 */
export const withdrawalNotices = {
  failed: '撤回失败。该成绩仍在公开列表，可重新尝试。',
  invalid: '这条成绩当前不在可撤回状态，请刷新记录后再试。',
  session: '当前登录状态需要重新确认，请重新登录后再撤回。',
  unresolved: '原动作仍未确认。未决不代表没有提交，请稍后再核对。',
  checkFailed: '暂时无法核对，请稍后再试。',
} as const
