import type { DraftTopicSelection, ExistingTopicSelection } from '../../src/features/community-hashtags/draft-topics.ts'
import type { HubSessionSnapshot } from '../../src/platform/hub/community-port.ts'
import type { HubHttpRequest, HubHttpResponse } from '../../src/platform/hub/transport.ts'
import { createAuthorDraft, createAuthorDraftSubmission } from '../../src/features/community-author/draft.ts'
import { addDraftTopic, prefillDraftTopic, setPrimaryDraftTopic } from '../../src/features/community-hashtags/draft-topics.ts'
import { bindCommunityTopics, resolveTopicComposePrefill } from '../../src/features/community-hashtags/public-runtime.ts'

export function installTopicFixture(host: {
  request: (channel: string, request: HubHttpRequest) => Promise<HubHttpResponse>
  cancel: (channel: string) => void
  readSession: () => void
  expose: (control: Record<string, unknown>) => void
  forbidden: () => never
}) {
  const origin = 'https://fixture.invalid'
  const environment = 'fixture'
  let scope: HubSessionSnapshot = { kind: 'guest', generation: 1 }
  const listeners = new Set<() => void>()
  let allowPrefill = false
  function change(next: HubSessionSnapshot) {
    scope = { ...next }
    listeners.forEach(listener => listener())
  }
  function inRealm(response: HubHttpResponse): HubHttpResponse {
    return JSON.parse(JSON.stringify(response))
  }
  function bind(app = 'topic-app', mismatch = false) {
    const base = { appBase: `${origin}/api/v1/apps/${app}`, environment }
    bindCommunityTopics({
      origin,
      app,
      environment,
      canPrefillCompose: () => allowPrefill,
      anonymous: { ...base, requestOnce: request => ({ result: host.request('anonymous', request).then(inRealm), cancel: () => host.cancel('anonymous') }) },
      session: {
        ...base,
        environment: mismatch ? 'wrong-deployment' : environment,
        current() {
          host.readSession()
          return scope
        },
        onChange(listener) {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        requestOnce(current, request, terminate) {
          if (current.generation !== scope.generation || current.kind !== scope.kind || current.kind === 'unavailable') {
            return host.forbidden()
          }
          const result = host.request(current.kind, request).then(inRealm).then((response) => {
            if (response.status === 401 && scope.generation === current.generation) {
              const next = { kind: 'unavailable', generation: current.generation + 1 } as const
              scope = next
              terminate?.(response.headers['www-authenticate'] === 'Bearer' ? 'unauthorized' : 'invalid-401')
              change(next)
            }
            return response
          })
          return { result, cancel: () => host.cancel(current.kind) }
        },
      },
    })
  }
  function permitPrefill() {
    allowPrefill = true
  }
  async function checkDraft(selection: DraftTopicSelection, prefilled: boolean) {
    const draft = { value: createAuthorDraft('draft-fixture') }
    draft.value.owner = 'fixture-old-owner'
    draft.value.text.category = 'networkExperience'
    draft.value.text.title = '示例标题'
    draft.value.text.body = '原来的本机草稿内容'
    draft.value.images = { getSnapshot: host.forbidden, upload: host.forbidden } as never
    if (prefilled) {
      draft.value.attempt = {
        get command() {
          return host.forbidden()
        },
      } as never
    }
    const original = addDraftTopic([], { name: '旧选择' }).topics
    draft.value.topics = prefilled
      ? prefillDraftTopic(original, selection as ExistingTopicSelection).topics
      : addDraftTopic(original, selection).topics
    draft.value.topics = setPrimaryDraftTopic(draft.value.topics.map(item => ({ ...item })), 1)
    const submission = createAuthorDraftSubmission({
      identity: new Proxy({}, { get: host.forbidden }) as never,
      author: { draftStatus: host.forbidden, myPost: host.forbidden },
      confirmation: { confirm: host.forbidden },
      retain: host.forbidden,
    })
    const message = await submission.submit(draft.value)
    return { topics: draft.value.topics, body: draft.value.text.body, message }
  }
  host.expose({ change, bind, permitPrefill, resolveTopicComposePrefill, checkDraft })
  bind()
}
