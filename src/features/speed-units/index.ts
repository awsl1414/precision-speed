export type SpeedUnit = 'Mbps' | 'MB/s'

export interface SpeedUnitStorage {
  read: () => unknown
  write: (unit: SpeedUnit) => void
}

export const DEFAULT_SPEED_UNIT: SpeedUnit = 'Mbps'

function roundSpeed(speed: number): string {
  const text = String(speed)
  const [integer, fraction = ''] = text.split('.')
  if (fraction.length <= 2 || speed >= 1e21) {
    return text
  }

  // 按十进制第三位判定进位，避免二进制浮点误差把 1.005 舍成 1。
  const hundredths = Number(`${integer}${fraction.slice(0, 2)}`) + Number(fraction.charAt(2) >= '5')
  return String(hundredths / 100)
}

export function formatSpeed(mbps: number | null | undefined, unit: SpeedUnit = DEFAULT_SPEED_UNIT): string {
  if (typeof mbps !== 'number' || !Number.isFinite(mbps) || mbps < 0) {
    return '—'
  }

  const speed = unit === 'MB/s' ? mbps / 8 : mbps
  if (mbps > 0 && speed < 0.01) {
    return `小于 0.01 ${unit}`
  }

  return `${roundSpeed(speed)} ${unit}`
}

export function formatLatency(milliseconds: number | null | undefined): string {
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) {
    return '—'
  }

  return `${Math.round(milliseconds)} ms`
}

export function createSpeedUnitPreference(storage?: SpeedUnitStorage) {
  let unit = DEFAULT_SPEED_UNIT
  try {
    const saved = storage?.read()
    if (saved === 'Mbps' || saved === 'MB/s') {
      unit = saved
    }
  }
  catch {
    // 读取失败时，页面仍需用默认单位显示读数。
  }

  const listeners = new Set<() => void>()

  return {
    getUnit: () => unit,
    setUnit(next: SpeedUnit) {
      const changed = next !== unit
      unit = next
      try {
        storage?.write(next)
      }
      catch {
        // 保存失败也保留本次使用的单位，让已打开的页面同步更新。
      }

      if (changed) {
        for (const listener of listeners) {
          listener()
        }
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
