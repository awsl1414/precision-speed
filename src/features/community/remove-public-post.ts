import { onUnload, shallowRef } from 'wevu'

const listeners = new Set<(postId: string) => void>()

export function removePublicPost(postId: string) {
  listeners.forEach(listener => listener(postId))
}

export function useRemovedPublicPosts() {
  const removed = shallowRef<ReadonlySet<string>>(new Set())
  const add = (postId: string) => {
    removed.value = new Set([...removed.value, postId])
  }
  listeners.add(add)
  onUnload(() => listeners.delete(add))
  return removed
}
