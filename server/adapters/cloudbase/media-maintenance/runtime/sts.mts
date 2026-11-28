import type { Buffer } from 'node:buffer'
import type { CosCredentials } from '../../media-cos/index.ts'
import { createHash, createHmac } from 'node:crypto'
import { field, unavailable } from '../../media-cos/client.ts'
import { readCosReviewCredentials } from '../../media-cos/index.ts'

export type ScfRoleCredentials = CosCredentials & { readonly sessionToken: string }

const host = 'sts.tencentcloudapi.com'
const contentType = 'application/json; charset=utf-8'
const algorithm = 'TC3-HMAC-SHA256'
const signedHeaders = 'content-type;host;x-tc-action'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest()

export function createAssumeReviewRole({ roleArn, region, now = Date.now, fetch: send = fetch }: {
  readonly roleArn: string
  readonly region: string
  readonly now?: () => number
  readonly fetch?: typeof fetch
}) {
  if (!/^qcs::cam::uin\/\d+:role(?:\/\d+|Name\/[\w-]+)$/.test(roleArn)
    || !/^[a-z]{2}(?:-[a-z\d]+)+$/.test(region)) {
    throw new TypeError('审核角色接入配置无效')
  }
  const body = JSON.stringify({ RoleArn: roleArn, RoleSessionName: 'precision-media-review', DurationSeconds: 3600 })
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-tc-action:assumerole\n`
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${hash(body)}`

  return async function assumeReviewRole(credential: ScfRoleCredentials, stopAtMs: number) {
    const nowMs = now()
    const deadlineMs = Math.min(stopAtMs, credential.expiresAtMs ?? stopAtMs)
    const remainingMs = Math.min(2500, deadlineMs - nowMs)
    if (!Number.isSafeInteger(remainingMs) || remainingMs <= 0) {
      return unavailable()
    }
    const timestamp = Math.floor(nowMs / 1000)
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10)
    const scope = `${date}/sts/tc3_request`
    const stringToSign = `${algorithm}\n${timestamp}\n${scope}\n${hash(canonicalRequest)}`
    const secretDate = hmac(`TC3${credential.secretKey}`, date)
    const signature = hmac(hmac(hmac(secretDate, 'sts'), 'tc3_request'), stringToSign).toString('hex')
    const response = await send(`https://${host}/`, {
      method: 'POST',
      headers: {
        'content-type': contentType,
        'authorization': `${algorithm} Credential=${credential.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
        'x-tc-action': 'AssumeRole',
        'x-tc-version': '2018-08-13',
        'x-tc-region': region,
        'x-tc-timestamp': timestamp.toString(),
        'x-tc-token': credential.sessionToken,
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(remainingMs),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return unavailable()
    }
    const result = field(await response.json(), 'Response')
    if (now() >= deadlineMs) {
      return unavailable()
    }
    return readCosReviewCredentials(result)
  }
}
