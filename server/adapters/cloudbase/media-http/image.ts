import type { IncomingMessage, ServerResponse } from 'node:http'
import type { createCommunityMedia } from '../../../modules/community-media/index.ts'
import type { CosImageReader } from '../media-cos/reads.ts'

export const communityImagePath = '/v1/community/image'
const imageTarget = new RegExp(`^${communityImagePath}/([\\w-]{1,128})/(thumb|full)$`)
// secureId 将 32 字节编码为无填充 Base64URL。变更签发格式时需同步这里。
const bearer = /^Bearer ([\w-]{43})$/i

export interface CommunityImageOptions extends CosImageReader, Pick<ReturnType<typeof createCommunityMedia>, 'authorizeImageRead'> {}

function rejectImage(res: ServerResponse, status: 404 | 503): void {
  res.statusCode = status
  res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.setHeader('Connection', 'close')
  res.end(status === 404 ? 'not found' : 'retry later')
}

export function createCommunityImageHandler(options: CommunityImageOptions | undefined) {
  return async function handleCommunityImage(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')

    const path = imageTarget.exec(req.url ?? '')
    const authorization = req.headersDistinct.authorization ?? []
    const token = authorization.length === 1 ? bearer.exec(authorization[0] ?? '')?.[1] : undefined
    if (req.method !== 'GET' || !path || !token || req.headers['transfer-encoding'] !== undefined
      || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
      return rejectImage(res, 404)
    }
    if (!options) {
      return rejectImage(res, 503)
    }

    try {
      const access = await options.authorizeImageRead({ token, imageId: path[1], variant: path[2] })
      if (access.status !== 200) {
        return rejectImage(res, access.status)
      }
      const bytes = await options.readSanitizedImage(access)
      res.statusCode = 200
      res.setHeader('Content-Type', access.mime)
      res.setHeader('Content-Length', access.sizeBytes)
      res.end(bytes)
    }
    catch {
      rejectImage(res, 503)
    }
  }
}
