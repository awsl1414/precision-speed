import type { PublicBoardSnapshot } from '../../src/features/ranking/anonymous-board.ts'
import type { ComparisonSnapshot } from '../../src/features/ranking/anonymous-comparison.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardCopy, comparisonCopy, withdrawalCopy, withdrawalNotices } from '../../src/features/ranking/state-copy.ts'

type Board = Pick<PublicBoardSnapshot, 'status' | 'activity' | 'failure'>

function copy(board: Board, options: { rows?: number, failedAction?: 'refresh' | 'more', hasLocalRecord?: boolean } = {}) {
  return boardCopy({
    ...board,
    failedAction: options.failedAction ?? 'refresh',
    rows: options.rows ?? 0,
    hasLocalRecord: options.hasLocalRecord ?? false,
  })
}

function comparison(state: Partial<ComparisonSnapshot>, input: { loading?: boolean, noPublic?: boolean } = {}) {
  return comparisonCopy({
    status: 'available',
    reading: null,
    result: null,
    canSend: false,
    nextExpiryMs: null,
    retryAtMs: null,
    ...state,
  }, { loading: input.loading ?? false, noPublic: input.noPublic ?? false })
}

test('首屏只铺骨架，加载提示交给我的对比卡片', () => {
  for (const status of ['idle', 'loading'] as const) {
    const result = copy({ status, activity: status === 'loading' ? 'refresh' : null, failure: null })
    assert.equal(result.skeleton, true)
    assert.equal(result.notice, null)
    assert.equal(result.empty, null)
    assert.equal(result.refreshNotice, '')
  }
  const loaded = copy({ status: 'loading', activity: 'refresh', failure: null }, { rows: 3 })
  assert.equal(loaded.skeleton, false, '已有记录时刷新不回到骨架')
  assert.equal(comparison({ status: 'no-record' }, { loading: true }).message, '正在加载近期成绩和对比数据')
})

test('空成功按本机是否有可公开成绩给出不同空态卡', () => {
  const local = copy({ status: 'empty', activity: null, failure: null }, { hasLocalRecord: true })
  assert.deepEqual(local.empty, {
    title: '暂无公开成绩',
    detail: '用户主动公开的成绩会显示在这里。',
    history: true,
  })
  const bare = copy({ status: 'empty', activity: null, failure: null })
  assert.equal(bare.empty?.detail, '用户主动公开的成绩会显示在这里。')
  assert.equal(bare.empty?.history, false, '本机没有成绩时不给历史入口')
  assert.equal(copy({ status: 'empty', activity: 'refresh', failure: null }).empty, null, '空榜刷新时不重复空态')
})

test('加载失败、未配置与到期各自独立，不冒充空榜', () => {
  const failed = copy({ status: 'failed', activity: null, failure: { kind: 'transport' } as never })
  assert.equal(failed.empty, null)
  assert.equal(failed.notice?.title, '近期测速记录加载失败')
  assert.equal(failed.notice?.detail, '请稍后重试。')
  assert.equal(failed.notice?.retry, 'refresh')

  const clock = copy({ status: 'failed', activity: null, failure: { kind: 'clock' } as never })
  assert.equal(clock.notice?.title, '无法确认成绩是否到期')

  const unconfigured = copy({ status: 'unconfigured', activity: null, failure: null })
  assert.equal(unconfigured.notice?.title, '公开榜单暂不可用')
  assert.equal(unconfigured.empty, null, '未配置不是空榜')

  assert.equal(copy({ status: 'expired', activity: null, failure: null }).notice?.title, '上次查询的成绩已到期')
})

test('刷新失败只留窄提示，更早记录失败才在记录下方给重试', () => {
  const refresh = copy({ status: 'stale', activity: null, failure: { kind: 'transport' } as never }, { rows: 3 })
  assert.equal(refresh.refreshNotice, '刷新失败，已保留有效记录')
  assert.equal(refresh.notice, null)

  const more = copy(
    { status: 'stale', activity: null, failure: { kind: 'transport' } as never },
    { rows: 3, failedAction: 'more' },
  )
  assert.equal(more.refreshNotice, '')
  assert.equal(more.notice?.title, '更早记录加载失败')
  assert.equal(more.notice?.detail, '已加载的记录仍可查看。')
  assert.equal(more.notice?.retry, 'more')
})

test('已加载记录全部到期时提示还能继续加载', () => {
  const expiredRows = copy({ status: 'ready', activity: null, failure: null })
  assert.equal(expiredRows.notice?.title, '当前已加载的记录均已到期或不可展示')
  assert.equal(expiredRows.notice?.retry, null)
  assert.equal(expiredRows.notice?.history, true)
  assert.equal(copy({ status: 'ready', activity: null, failure: null }, { rows: 2 }).notice, null)
})

test('我的对比区分「无任何成绩」和「暂无可对比的本机成绩」', () => {
  const both = comparison({ status: 'no-record' }, { noPublic: true })
  assert.deepEqual(both.prompt, ['测一次，看看你的网速', '超过多少公开成绩'])
  assert.equal(both.message, '')
  assert.equal(both.action, 'measure')

  const local = comparison({ status: 'no-record' })
  assert.deepEqual(local.prompt, [])
  assert.equal(local.message, '近 7 天暂无可对比的本机成绩')
  assert.equal(local.action, 'measure')
})

test('对比各状态给出 Figma 的强调行、说明与动作', () => {
  const insufficient = comparison({ status: 'insufficient', canSend: true, result: { asOfMs: 0, sampleCount: 3, downloadPercentile: null, uploadPercentile: null } })
  assert.equal(insufficient.headline, '公开成绩样本不足')
  assert.equal(insufficient.message, '至少 20 条可比成绩后显示百分比')

  const failed = comparison({ status: 'failed', canSend: true })
  assert.equal(failed.headline, '对比暂不可用')
  assert.equal(failed.message, '本次实测值仍可查看')
  assert.equal(failed.action, 'request')
  assert.equal(failed.requestLabel, '重试对比')

  assert.equal(comparison({ status: 'history' }).action, 'retry', '历史读取失败可重试对比')
  assert.equal(comparison({ status: 'history' }).message, '暂未读取本机测速历史')
  assert.equal(comparison({ status: 'clock' }).action, 'measure')
  assert.equal(comparison({ status: 'transport' }).message, '比较服务暂不可用，本机读数仍可查看。')
  assert.equal(comparison({ status: 'loading' }).message, '正在查询对比…')
})

test('限流时说明仍保留了哪份数据', () => {
  const retained = comparison({ status: 'failed', retryAtMs: 10, result: { asOfMs: 0, sampleCount: 21, downloadPercentile: 50, uploadPercentile: 40 } })
  assert.equal(retained.message, '查询过于频繁，请稍后重试。下方为上次查询结果。')
  const bare = comparison({ status: 'no-record', retryAtMs: 10 })
  assert.equal(bare.message, '查询过于频繁，请稍后重试。本机读数仍可查看。')
})

test('行内撤回四阶段文案与 Figma 一致，页面与状态机共用同一份', () => {
  assert.deepEqual(withdrawalCopy.confirm, {
    title: '撤回公开成绩',
    description: '这条成绩将从近期记录和后续对比样本中移除。本机历史仍可查看。',
    confirm: '确认撤回',
    close: '取消',
  })
  assert.deepEqual(withdrawalCopy.busy, {
    title: '正在撤回公开',
    description: '这条成绩的撤回请求正在处理。',
    confirm: '撤回中…',
    close: '取消',
  })
  assert.deepEqual(withdrawalCopy.changed, {
    title: '公开记录已更新',
    description: '请刷新确认最新记录，再决定是否撤回。',
    confirm: '刷新记录',
    close: '取消',
  })
  assert.deepEqual(withdrawalCopy.unresolved, {
    title: '撤回结果待核对',
    description: '已保留当前记录。重试时会先核对公开状态。',
    confirm: '重试核对',
    close: '取消',
  })
  assert.equal(withdrawalNotices.failed, '撤回失败。该成绩仍在公开列表，可重新尝试。')
})

test('无溯源与凭证失效各自成句：文案不同、都引导重新测速、都不发请求', () => {
  const registration = comparison({ status: 'registration' })
  assert.equal(registration.message, '无法确认这条成绩的比较口径，请重新测速。')
  assert.equal(registration.action, 'measure')

  const attribution = comparison({ status: 'attribution' })
  assert.equal(attribution.message, '无法核实这条成绩是否已私存，或缺少有效的比较凭证。暂不能比较。')
  assert.equal(attribution.action, 'measure')

  const clock = comparison({ status: 'clock' })
  assert.equal(clock.message, '无法确认比较时限，请检查设备时间。')
  assert.equal(clock.action, 'measure')

  // 三者都不能显示成服务不可用，也不提供发送动作。
  for (const copy of [registration, attribution, clock]) {
    assert.notEqual(copy.message, '比较服务暂不可用，本机读数仍可查看。')
    assert.notEqual(copy.action, 'request')
  }
})
