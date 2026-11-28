import type { MediaObjectKind } from '../../../../modules/community-media/model.ts'
import type { MediaInspectionConfig } from '../inspection-cursors.ts'
import process from 'node:process'
import { mediaPrefixes } from '../../media-cos/keys.ts'
import { createCloudbaseMaintenancePersistence } from './cloudbase.mts'
import { createScfMediaMaintenance } from './scf.mts'

function inspectionConfig(env: NodeJS.ProcessEnv, bucket: string): MediaInspectionConfig | undefined {
  if (env.MEDIA_INSPECTION_EXCLUSIVE_BUCKET !== bucket || !env.MEDIA_INSPECTION_EXCLUSIVE_PREFIXES) {
    return
  }
  const prefixes = env.MEDIA_INSPECTION_EXCLUSIVE_PREFIXES.split(',')
  const kinds = (Object.keys(mediaPrefixes) as MediaObjectKind[]).filter(kind => prefixes.includes(mediaPrefixes[kind]))
  if (kinds.length === prefixes.length) {
    return { bucket, kinds }
  }
}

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
  const bucket = required('COS_BUCKET')
  const region = required('COS_REGION')
  const inspection = inspectionConfig(env, bucket)
  const childEntry = 'sanitize.mjs'
  return createScfMediaMaintenance({
    appId,
    appSecret: required('WX_APP_SECRET'),
    bucket,
    region,
    downloadBaseUrl: required('MEDIA_ORIGIN'),
    reviewRoleArn: required('MEDIA_REVIEW_ROLE_ARN'),
    functionTimeoutMs: milliseconds('MEDIA_FUNCTION_TIMEOUT_MS'),
    reserveMs: milliseconds('MEDIA_FUNCTION_RESERVE_MS'),
    reviewLeaseMs: milliseconds('MEDIA_REVIEW_LEASE_MS'),
    mediaLeaseMs: milliseconds('MEDIA_OBJECT_LEASE_MS'),
    sanitizeEntry: new URL(childEntry, import.meta.url),
    ...(inspection && { inspectionKinds: inspection.kinds }),
    openPersistence: createCloudbaseMaintenancePersistence({ scope: { appId, environmentId }, region, inspection }),
  })
}

let invoke: ReturnType<typeof createConfiguredMaintenance> | undefined

export async function main(_event: unknown, context: unknown, enteredAtMs: number) {
  invoke ??= createConfiguredMaintenance()
  const report = await invoke(context, enteredAtMs)
  process.stdout.write(`${JSON.stringify(report)}\n`)
  return report
}
