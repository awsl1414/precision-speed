import { responseHeaders, textBytes } from './fixture.ts'

export const HUB_ORIGIN = 'https://hub.example.invalid'
export const HUB_APP = 'precision-speed'
export const HUB_ROUTE = `${HUB_ORIGIN}/api/v1/apps/${HUB_APP}/speed-test-candidates`
export const FIRST_NODE = 'https://a.example.invalid:8080'
export const SECOND_NODE = 'https://b.example.invalid'
export const THIRD_NODE = 'https://c.example.invalid'

export function hubNode(origin: string, id: string, operator: string | null = null) {
  return {
    id,
    operator,
    province: null,
    city: null,
    ping_url: `${origin}/hello`,
    download_url: `${origin}/download`,
    upload_url: `${origin}/upload`,
  }
}

export function hubFixture(...candidates: ReturnType<typeof hubNode>[]) {
  return { snapshot_version: 'fixture-v1', candidates }
}

export function jsonFixture(value: unknown, additionalHeaders: Record<string, string> = {}) {
  const data = textBytes(JSON.stringify(value))
  return { data, headers: { ...responseHeaders(data.byteLength, 'application/json'), 'Cache-Control': 'no-store', 'x-request-id': 'fixture-request', ...additionalHeaders } }
}
