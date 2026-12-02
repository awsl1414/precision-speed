const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const HTTPS_ORIGIN = /^https:\/\/([a-z\d.-]+)(?::([1-9]\d{0,4}))?\/?$/i
const APP_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * HTTPS 源的唯一解析。语法、主机卫生和端口范围只在这里判定一次，
 * 应用根、候选与公网自查地址、媒体目标、清单登记都用这个值拼装和比较。
 *
 * 返回规范化写法：主机小写、省去默认端口 443、不带末尾斜杠。
 * 返回 `undefined` 表示这不是一个可用的源——调用方据此闭锁，不自行再判一遍格式。
 */
export function readHttpsOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return
  }
  const match = HTTPS_ORIGIN.exec(value)
  // `$` 也匹配末尾换行符之前，因此要求整串命中，避免 `https://host\n` 混进来。
  if (!match || match[0] !== value) {
    return
  }
  const hostname = match[1].toLowerCase()
  const names = hostname.split('.')
  const finalLabel = names[names.length - 1]
  const port = match[2] === undefined ? 443 : Number(match[2])
  // 末段必须以字母开头：排除全数字和 `0x` 前缀的主机（IPv4、畸形域名）。
  if (hostname.length > 253 || names.length < 2 || !names.every(name => DNS_LABEL.test(name))
    || !/^[a-z]/.test(finalLabel) || port > 65535) {
    return
  }
  return `https://${hostname}${port === 443 ? '' : `:${port}`}`
}

/** Hub 应用段（`/api/v1/apps/{app}` 的 `app`）：小写字母、数字和连字符，最长 63。 */
export function readAppSegment(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length <= 63 && value.trim() === value && APP_SEGMENT.test(value)) {
    return value
  }
}
