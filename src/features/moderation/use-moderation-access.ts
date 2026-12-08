import type { IdentityPrompt } from '../identity/contracts.ts'
import type { ModerationAccessState } from './access.ts'
import { onUnload, ref } from 'wevu'
import { createModerationAccess } from './access.ts'
import { moderationSources } from './sources.ts'

export function useModerationAccess() {
  const { identity } = moderationSources
  const state = ref<ModerationAccessState>({ phase: 'checking' })
  const login = ref<IdentityPrompt | null>(null)
  const access = createModerationAccess(identity, value => state.value = value)
  const unsubscribe = identity.subscribe(({ prompt }) => {
    login.value = access.isChecking() && prompt?.action === 'moderate' ? prompt : null
    if (login.value) {
      state.value = { phase: 'checking' }
    }
  })

  onUnload(() => {
    unsubscribe()
    access.dispose()
  })

  return { ...access, state, login, confirmLogin: identity.login, cancelLogin: identity.cancelLogin }
}
