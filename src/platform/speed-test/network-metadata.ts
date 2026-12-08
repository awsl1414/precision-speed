const PROVINCES = [
  ['11', '北京市', '北京', 'beijing'],
  ['12', '天津市', '天津', 'tianjin'],
  ['13', '河北省', '河北', 'hebei'],
  ['14', '山西省', '山西', 'shanxi'],
  ['15', '内蒙古自治区', '内蒙古', 'inner mongolia'],
  ['21', '辽宁省', '辽宁', 'liaoning'],
  ['22', '吉林省', '吉林', 'jilin'],
  ['23', '黑龙江省', '黑龙江', 'heilongjiang'],
  ['31', '上海市', '上海', 'shanghai'],
  ['32', '江苏省', '江苏', 'jiangsu'],
  ['33', '浙江省', '浙江', 'zhejiang'],
  ['34', '安徽省', '安徽', 'anhui'],
  ['35', '福建省', '福建', 'fujian'],
  ['36', '江西省', '江西', 'jiangxi'],
  ['37', '山东省', '山东', 'shandong'],
  ['41', '河南省', '河南', 'henan'],
  ['42', '湖北省', '湖北', 'hubei'],
  ['43', '湖南省', '湖南', 'hunan'],
  ['44', '广东省', '广东', 'guangdong'],
  ['45', '广西壮族自治区', '广西', 'guangxi'],
  ['46', '海南省', '海南', 'hainan'],
  ['50', '重庆市', '重庆', 'chongqing'],
  ['51', '四川省', '四川', 'sichuan'],
  ['52', '贵州省', '贵州', 'guizhou'],
  ['53', '云南省', '云南', 'yunnan'],
  ['54', '西藏自治区', '西藏', 'tibet'],
  ['61', '陕西省', '陕西', 'shaanxi'],
  ['62', '甘肃省', '甘肃', 'gansu'],
  ['63', '青海省', '青海', 'qinghai'],
  ['64', '宁夏回族自治区', '宁夏', 'ningxia'],
  ['65', '新疆维吾尔自治区', '新疆', 'xinjiang'],
] as const

type Province = (typeof PROVINCES)[number][0]
const CARRIERS = ['telecom', 'unicom', 'mobile', 'cernet', 'cbn-mobile', 'cbn-fixed'] as const
type Carrier = (typeof CARRIERS)[number]

const CARRIER_ALIASES = new Map<string, Carrier>([
  ['电信', 'telecom'],
  ['中国电信', 'telecom'],
  ['中国电信集团有限公司', 'telecom'],
  ['china telecom', 'telecom'],
  ['联通', 'unicom'],
  ['中国联通', 'unicom'],
  ['中国联合网络通信有限公司', 'unicom'],
  ['china unicom', 'unicom'],
  ['移动', 'mobile'],
  ['中国移动', 'mobile'],
  ['中国移动通信集团有限公司', 'mobile'],
  ['china mobile', 'mobile'],
  ['china mobile communications group co., ltd.', 'mobile'],
  ['教育网', 'cernet'],
  ['中国教育和科研计算机网', 'cernet'],
  ['cernet', 'cernet'],
  // 中国广电同时经营移动网和固网，别名必须明确区分业务。
  // https://www.miit.gov.cn/xwdt/gxdt/sjdt/art/2020/art_a9512875ca724c8cadba54165c5132a8.html
  // https://cqca.miit.gov.cn/zwgk/xyjd/fwjd/art/2026/art_0ae1277790e24c578272688df9b0b3ac.html
  ['中广电移动', 'cbn-mobile'],
  ['中广电移动网络有限公司', 'cbn-mobile'],
  ['广电移动', 'cbn-mobile'],
  ['广电5g', 'cbn-mobile'],
  ['中国广电5g', 'cbn-mobile'],
  ['广电宽带', 'cbn-fixed'],
  ['重庆广电宽带', 'cbn-fixed'],
  ['重庆有线', 'cbn-fixed'],
  ['重庆有线电视网络有限公司', 'cbn-fixed'],
])

// 主干网名称见 APNIC 注册记录，按 AS 号检索后再扩充映射。
// https://wq.apnic.net/static/search.html
const ASN_CARRIERS = new Map<string, Carrier>([
  ['AS4134', 'telecom'],
  ['AS4837', 'unicom'],
  ['AS9808', 'mobile'],
  ['AS4538', 'cernet'],
])
const HOSTING_ASNS = new Set(['AS45090', 'AS45102'])
const HOSTING_ALIASES = new Set([
  '代理',
  '代理服务器',
  '机房',
  '数据中心',
  '腾讯云',
  '阿里云',
  'proxy',
  'vpn',
  'hosting',
  'data center',
  'datacenter',
  'tencent cloud',
  'alibaba cloud',
])

const NON_MAINLAND = /^(?:hong kong|macao|macau|taiwan)(?: |$)|^(?:香港|澳门|澳門|台湾|臺灣|台灣)/

export function asProvince(value: unknown): Province | null {
  return PROVINCES.find(([code]) => code === value)?.[0] ?? null
}

export function asCarrier(value: unknown): Carrier | null {
  return CARRIERS.find(carrier => carrier === value) ?? null
}

function normalized(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : ''
}

export function regionHint(value: unknown): { mainland: boolean, province: Province | null } {
  const region = normalized(value)
  const china = /^(?:china(?: |$)|中国(?:大陆)? *)/.exec(region)
  const locality = china ? region.slice(china[0].length) : region
  if (NON_MAINLAND.test(locality)) {
    return { mainland: false, province: null }
  }
  for (const [code, fullName, shortName, english] of PROVINCES) {
    if ([fullName, shortName, english].some(alias => locality === alias || locality.startsWith(`${alias} `))) {
      return { mainland: true, province: code }
    }
  }
  const explicitMainland = /^(?:china|中国|中国大陆)(?: |$)/.test(region)
  return { mainland: value == null || (typeof value === 'string' && (!region || explicitMainland)), province: null }
}

function readAsn(value: unknown): string {
  const asn = typeof value === 'number' ? `AS${value}` : normalized(value).toUpperCase()
  return /^AS[1-9]\d{0,9}$/.test(asn) && asn.trim() === asn ? asn : ''
}

export function isKnownProxyOrHosting(value: Readonly<Record<string, unknown>>): boolean {
  const categories = [value.isp, value.llc, value.region].map(normalized)
  return value.is_proxy === true || value.is_vpn === true || value.is_hosting === true
    || categories.some(category => HOSTING_ALIASES.has(category) || /(?:^|[ (])(?:proxy|vpn|idc)(?:[ )]|$)|机房|代理服务器|数据中心/.test(category))
    || HOSTING_ASNS.has(readAsn(value.asn))
}

export function carrierHint(isp: unknown, asn: unknown): Carrier | null {
  const byName = CARRIER_ALIASES.get(normalized(isp))
  const byAsn = ASN_CARRIERS.get(readAsn(asn))
  return byName && byAsn && byName !== byAsn ? null : byName ?? byAsn ?? null
}
