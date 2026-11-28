export function isCommunityHttpsOrigin(origin: string | undefined): origin is string {
  const match = origin && /^https:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?$/.exec(origin)
  if (!match || match[0] !== origin) {
    return false
  }
  const [, host, port] = match
  return host.length <= 253 && /\.[a-z][a-z0-9-]*$/.test(host)
    && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    && (port === undefined || (port !== '443' && Number(port) <= 65535))
}

export function isCommunityCosUploadOrigin(origin: string | undefined): origin is string {
  return isCommunityHttpsOrigin(origin)
    && /^https:\/\/[a-z\d][a-z\d-]{0,51}-\d{5,20}\.cos\.[a-z]{2}(?:-[a-z\d]+)+\.myqcloud\.com$/.test(origin)
}
