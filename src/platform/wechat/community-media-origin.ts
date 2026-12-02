import { readHttpsOrigin } from '../hub/origin.ts'

/** COS 上传源只允许腾讯云对象存储的桶域名，其余主机即使合法 HTTPS 也不放行。 */
export function isCommunityCosUploadOrigin(origin: string | undefined): origin is string {
  const source = readHttpsOrigin(origin)
  return source !== undefined
    && /^https:\/\/[a-z\d][a-z\d-]{0,51}-\d{5,20}\.cos\.[a-z]{2}(?:-[a-z\d]+)+\.myqcloud\.com$/.test(source)
}
