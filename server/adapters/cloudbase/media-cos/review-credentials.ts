import type { CosCredentials } from './client.ts'
import { field, unavailable } from './client.ts'

export function readCosReviewCredentials(assumeRoleResult: unknown): Required<CosCredentials> {
  const credentials = field(assumeRoleResult, 'Credentials')
  const expiredTime = field(assumeRoleResult, 'ExpiredTime')
  const secretId = field(credentials, 'TmpSecretId')
  const secretKey = field(credentials, 'TmpSecretKey')
  const sessionToken = field(credentials, 'Token')
  if (field(assumeRoleResult, 'Error') !== undefined
    || typeof expiredTime !== 'number' || !Number.isSafeInteger(expiredTime) || expiredTime <= 0
    || !Number.isSafeInteger(expiredTime * 1000)
    || typeof secretId !== 'string' || !secretId
    || typeof secretKey !== 'string' || !secretKey
    || typeof sessionToken !== 'string' || !sessionToken) {
    return unavailable()
  }
  return { secretId, secretKey, sessionToken, expiresAtMs: expiredTime * 1000 }
}
