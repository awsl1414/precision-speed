import process from 'node:process'
import { createCloudbaseMaintenancePersistence } from './cloudbase.mts'
import { createScfMediaMaintenance } from './scf.mts'

function createConfiguredMaintenance() {
  const env = process.env
  function required(name: string) {
    const value = env[name]
    if (!value || value.trim() !== value) {
      throw new TypeError('配图维护环境配置不完整')
    }
    return value
  }
  function milliseconds(name: string) {
    const value = required(name)
    if (!/^\d+$/.test(value)) {
      throw new TypeError('配图维护时限配置无效')
    }
    return Number(value)
  }

  const appId = required('WX_APPID')
  const environmentId = required('CLOUDBASE_ENV')
  const region = required('COS_REGION')
  const childEntry = 'sanitize.mjs'
  return createScfMediaMaintenance({
    appId,
    appSecret: required('WX_APP_SECRET'),
    bucket: required('COS_BUCKET'),
    region,
    downloadBaseUrl: required('MEDIA_ORIGIN'),
    reviewRoleArn: required('MEDIA_REVIEW_ROLE_ARN'),
    functionTimeoutMs: milliseconds('MEDIA_FUNCTION_TIMEOUT_MS'),
    reserveMs: milliseconds('MEDIA_FUNCTION_RESERVE_MS'),
    reviewLeaseMs: milliseconds('MEDIA_REVIEW_LEASE_MS'),
    mediaLeaseMs: milliseconds('MEDIA_OBJECT_LEASE_MS'),
    sanitizeEntry: new URL(childEntry, import.meta.url),
    openPersistence: createCloudbaseMaintenancePersistence({ scope: { appId, environmentId }, region }),
  })
}

let invoke: ReturnType<typeof createConfiguredMaintenance> | undefined

export async function main(_event: unknown, context: unknown, enteredAtMs: number) {
  invoke ??= createConfiguredMaintenance()
  const report = await invoke(context, enteredAtMs)
  process.stdout.write(`${JSON.stringify(report)}\n`)
  return report
}
