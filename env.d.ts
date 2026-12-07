// Hub 联调配置只在此声明形状；默认全空即闭锁，构建或本机覆盖才可能开启。
interface ImportMetaEnv {
  readonly VITE_PRECISION_SPEED_HUB_TRUSTED?: string
  readonly VITE_PRECISION_SPEED_HUB_ORIGIN?: string
  readonly VITE_PRECISION_SPEED_HUB_APP?: string
  readonly VITE_PRECISION_SPEED_HUB_ENVIRONMENT?: string
  readonly VITE_PRECISION_SPEED_HUB_APP_ID?: string
  readonly VITE_PRECISION_SPEED_HUB_CLOCK_SKEW_MS?: string
  readonly VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS?: string
  readonly VITE_PRECISION_SPEED_PUBLICATION_DIAGNOSTICS?: string
  readonly VITE_PRECISION_SPEED_WARMUP_MS?: string
  readonly VITE_PRECISION_SPEED_READING_INTERVAL_MS?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
