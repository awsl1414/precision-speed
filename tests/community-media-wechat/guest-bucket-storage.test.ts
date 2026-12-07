import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { createWechatGuestBucketStorage, guestBucketKey } from '../../src/platform/wechat/guest-bucket-storage.ts'

/*
 * 游客桶要「跨页面、跨冷启动」可用，所以这层必须只依赖宿主存储，并且对坏值保守：
 * 读不到、形状不符、已过期一律当作没有桶，让调用方重签——匿名桶没有可恢复的历史，
 * 沿用坏值比重建更危险。
 */

const APP = '5de6475c-8754-4e20-a733-df397f4fedb0'
const DEPLOYMENT = 'c468826c-1f53-48c6-8100-be695c3fa872'
const store = new Map<string, unknown>()
let now = 1_000

// 只实现这层用到的三个方法；其余宿主能力不属于本用例的断言范围。
Object.assign(globalThis, {
  wx: {
    getStorageSync: (key: string) => (store.has(key) ? store.get(key) : ''),
    setStorageSync: (key: string, value: unknown) => {
      store.set(key, value)
    },
    removeStorageSync: (key: string) => {
      store.delete(key)
    },
  },
})

beforeEach(() => {
  store.clear()
  now = 1_000
})

const storage = () => createWechatGuestBucketStorage(() => now)
const valid = { guestToken: 'guest-token-1', expiresAtMs: 2_000, bucketId: 'bucket-1' }

test('存储键带应用与部署作用域，同一台设备上不同应用不串味', () => {
  assert.equal(guestBucketKey(APP, DEPLOYMENT), `precision-speed:guest:v1:${APP}:${DEPLOYMENT}`)
  // 键段里含分隔符会串味，直接判不可用而不是拼接。
  assert.equal(guestBucketKey('app:x', DEPLOYMENT), undefined)
  assert.equal(guestBucketKey(APP, ''), undefined)
})

test('写入后能跨实例读回：这是「游客无感」的基础', () => {
  storage().write(APP, DEPLOYMENT, valid)
  // 新实例模拟冷启动后重新进入页面。
  assert.deepEqual(storage().read(APP, DEPLOYMENT), valid)
})

test('过期的桶视为不存在，不做续期', () => {
  const s = storage()
  s.write(APP, DEPLOYMENT, valid)
  now = 2_000
  assert.equal(s.read(APP, DEPLOYMENT), undefined, '到期即丢弃')
})

test('坏值一律读不出，调用方据此重签', () => {
  const s = storage()
  const bad = [
    { ...valid, guestToken: 'has space' },
    { ...valid, guestToken: '' },
    { ...valid, expiresAtMs: 'soon' },
    { ...valid, expiresAtMs: 0 },
    { ...valid, bucketId: 'has space' },
    { ...valid, bucketId: '' },
    null,
    'oops',
  ]
  for (const value of bad) {
    store.clear()
    store.set(guestBucketKey(APP, DEPLOYMENT)!, value)
    assert.equal(s.read(APP, DEPLOYMENT), undefined, JSON.stringify(value))
  }
})

test('读取抛错与缺失同处理：返回 undefined 而不是抛给页面', () => {
  Object.assign(globalThis, {
    wx: {
      getStorageSync: () => {
        throw new Error('storage broken')
      },
      setStorageSync: () => {},
      removeStorageSync: () => {},
    },
  })
  assert.equal(storage().read(APP, DEPLOYMENT), undefined)
})

test('清掉桶之后读不到，用于令牌失效与换桶', () => {
  const s = storage()
  s.write(APP, DEPLOYMENT, valid)
  s.clear(APP, DEPLOYMENT)
  assert.equal(s.read(APP, DEPLOYMENT), undefined)
})

test('写入失败不抛给页面：本轮令牌仍可用于本次会话', () => {
  Object.assign(globalThis, {
    wx: {
      getStorageSync: () => '',
      setStorageSync: () => {
        throw new Error('quota')
      },
      removeStorageSync: () => {},
    },
  })
  storage().write(APP, DEPLOYMENT, valid)
})
