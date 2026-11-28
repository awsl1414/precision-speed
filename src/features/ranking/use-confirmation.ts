import type { IdentityPrompt } from '../identity/index.ts'
import type { PublicationConfirmationResult, RankingPublicationConfirmation } from './publication.ts'
import { onUnload, ref } from 'wevu'
import { cloudRuntime } from '../../platform/wechat/cloud-runtime.ts'

export function useRankingConfirmation() {
  const action = ref<'publish' | 'withdraw' | null>(null)
  const prompt = ref<IdentityPrompt | null>(null)
  const busy = ref(false)
  const feedback = ref('')
  const blocked = ref(false)
  let flow: RankingPublicationConfirmation | undefined
  const unsubscribe = cloudRuntime.identity.subscribe(state => prompt.value = flow?.prompt(state) ?? null)

  function close() {
    flow?.dispose()
    flow = undefined
    action.value = null
    prompt.value = null
    busy.value = false
    feedback.value = ''
    blocked.value = false
  }

  onUnload(() => {
    close()
    unsubscribe()
  })

  async function confirm(): Promise<PublicationConfirmationResult | undefined> {
    const current = flow
    if (!current || busy.value || blocked.value) {
      return
    }
    busy.value = true
    feedback.value = ''
    try {
      const result = await current.confirm()
      if (current !== flow) {
        return
      }
      switch (result.status) {
        case 'complete':
          close()
          break
        case 'cancelled':
          break
        case 'confirm-again':
          feedback.value = '已核对当前状态，请再次确认操作。'
          break
        case 'stale':
          blocked.value = true
          feedback.value = '记录或登录状态已更新，请关闭并从刷新后的列表重新确认。'
          break
        case 'expired':
          blocked.value = true
          feedback.value = '已到公开截止时间。'
          break
        case 'invalid':
          feedback.value = '这条成绩无法公开，请重新测速。'
          break
        case 'not-configured':
          feedback.value = '排行服务暂不可用，请稍后重试。'
          break
        case 'busy':
          feedback.value = '已有操作正在处理，请稍后重试。'
          break
        case 'unknown':
          feedback.value = '上次操作的结果待核对，请重试。'
          break
        case 'failed':
          feedback.value = result.error.code === 'AUTH_REQUIRED'
            ? '登录已失效，请再次确认后登录。'
            : '暂时无法完成操作，请重试。'
          break
      }
      return result
    }
    catch {
      if (current === flow) {
        feedback.value = '暂时无法完成操作，请重试。'
      }
    }
    finally {
      if (current === flow) {
        busy.value = false
      }
    }
  }

  return {
    action,
    prompt,
    busy,
    feedback,
    blocked,
    confirm,
    close,
    open(next: 'publish' | 'withdraw', confirmation: RankingPublicationConfirmation) {
      close()
      action.value = next
      flow = confirmation
    },
    login: () => flow?.login(),
    cancelLogin: () => flow?.cancelLogin(),
  }
}
