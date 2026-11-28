function ipv4Parts(value: string): number[] | null {
  const parts = value.split('.')
  if (parts.length !== 4 || parts.some(part => !/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) {
    return null
  }
  return parts.map(Number)
}

function isPublicIpv4(value: string): boolean {
  const parts = ipv4Parts(value)
  if (!parts) {
    return false
  }
  const [a, b, c] = parts
  // IANA 特殊用途及组播网段不能作为用户公网出口。
  // https://www.iana.org/assignments/iana-ipv4-special-registry/iana-ipv4-special-registry.xhtml
  return !(a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99) || b === 168))
    || (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    || (a === 203 && b === 0 && c === 113))
}

function ipv6Parts(value: string): number[] | null {
  let address = value
  if (address.includes('.')) {
    const separator = address.lastIndexOf(':')
    const tail = ipv4Parts(address.slice(separator + 1))
    if (separator < 0 || !tail) {
      return null
    }
    const [a, b, c, d] = tail
    address = `${address.slice(0, separator + 1)}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`
  }
  const sections = address.split('::')
  const left = sections[0] ? sections[0].split(':') : []
  const right = sections[1] ? sections[1].split(':') : []
  const groups = [...left, ...right]
  const missing = 8 - groups.length
  if (sections.length > 2 || groups.some(group => !/^[0-9a-f]{1,4}$/i.test(group))
    || (sections.length === 1 ? missing !== 0 : missing < 1)) {
    return null
  }
  return [...left, ...'0'.repeat(missing), ...right].map(group => Number.parseInt(group, 16))
}

function isPublicIpv6(value: string): boolean {
  const parts = ipv6Parts(value)
  if (!parts) {
    return false
  }
  const [first, second] = parts
  // 排除全球单播以外的地址、IETF 专用段、文档网段和 6to4。
  // https://www.iana.org/assignments/iana-ipv6-special-registry/iana-ipv6-special-registry.xhtml
  return first >= 0x2000 && first < 0x4000
    && !(first === 0x2001 && (second < 0x0200 || second === 0x0DB8))
    && first !== 0x2002 && !(first === 0x3FFF && second < 0x1000)
}

export function publicIp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 45 || /[^0-9a-f:.]/i.test(value)) {
    return null
  }
  return (value.includes(':') ? isPublicIpv6(value) : isPublicIpv4(value)) ? value : null
}
