// Hub 联调门的唯一读取处。受信装配入口与测速运行时都从这里取同一个判定：
// 同一道门在两处各读一次时，打包或环境替换可能让它们给出不同答案（一处开、一处关）。
// `1` 是唯一开启值；缺省、空串和其他字面量都表示未配置，保持静默闭锁。
// 宿主测试以纯 Node 加载本模块时没有 `import.meta.env`，因此先探测再读。
export const hubTrustedEnabled: boolean = typeof import.meta.env === 'undefined'
  ? false
  : import.meta.env.VITE_PRECISION_SPEED_HUB_TRUSTED === '1'
