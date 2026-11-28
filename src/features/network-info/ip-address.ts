function isIpv4(input: string): boolean {
  const parts = input.split('.')
  return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
}

function isIpv6(input: string): boolean {
  let address = input
  if (address.includes('.')) {
    const separator = address.lastIndexOf(':')
    if (separator < 0 || !isIpv4(address.slice(separator + 1))) {
      return false
    }
    address = `${address.slice(0, separator + 1)}0:0`
  }
  const groups = address.split('::')
  const [start, end] = groups
  const parts = [...(start ? start.split(':') : []), ...(end ? end.split(':') : [])]
  if (!parts.every(part => /^[0-9a-f]{1,4}$/i.test(part))) {
    return false
  }
  if (groups.length === 1) {
    return parts.length === 8
  }
  return groups.length === 2 && parts.length < 8
}

export function readIpAddress(input: unknown): string | null {
  if (typeof input !== 'string') {
    return null
  }
  const address = input.trim()
  if (address === '0.0.0.0' || /^[0:]+$/.test(address)) {
    return null
  }
  return (isIpv4(address) || isIpv6(address)) ? address : null
}
