import type { CloudbaseMediaSdk } from '../server.ts'
import process from 'node:process'
import cloudbase from '@cloudbase/node-sdk'
import { createMediaHttpServer } from '../server.ts'

function reportStartupFailure() {
  process.stderr.write('媒体审核回调服务启动失败，请检查部署配置和监听端口\n')
  process.exitCode = 1
}

try {
  // SDK 4.x 的类型仍声明旧版数据库接口，实际事务参数和返回值由锁定包的本地测试核对。
  const server = createMediaHttpServer(cloudbase as unknown as CloudbaseMediaSdk, process.env)
  server.once('error', reportStartupFailure)
  server.listen(9000, '0.0.0.0')
}
catch {
  reportStartupFailure()
}
