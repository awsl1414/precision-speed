import type { CosCredentials } from '../../media-cos/index.ts'
import process from 'node:process'

const roleKeys = ['TENCENTCLOUD_SECRETID', 'TENCENTCLOUD_SECRETKEY', 'TENCENTCLOUD_SESSIONTOKEN'] as const

function readRoleFields(source: unknown) {
  if (source && typeof source === 'object' && roleKeys.some(key => Object.hasOwn(source, key))) {
    const fields = source as Record<string, unknown>
    return roleKeys.map(key => Object.hasOwn(fields, key) ? fields[key] : undefined)
  }
}

function contextEnvironment(context: unknown): unknown {
  if (context && typeof context === 'object' && 'environment' in context && typeof context.environment === 'string') {
    try {
      return JSON.parse(context.environment)
    }
    catch {
      return undefined
    }
  }
}

export function readCosRole(context: unknown): CosCredentials {
  const [secretId, secretKey, sessionToken] = readRoleFields(context)
    ?? readRoleFields(contextEnvironment(context))
    ?? roleKeys.map(key => process.env[key])
  if (typeof secretId !== 'string' || typeof secretKey !== 'string' || typeof sessionToken !== 'string') {
    throw new TypeError('COS 运行角色临时凭据不完整')
  }
  return { secretId, secretKey, sessionToken }
}
