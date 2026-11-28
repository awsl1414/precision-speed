import type { CommunityImageVariant } from '../../../shared/cloud/media.ts'
import type { CommunityMediaRequest } from './contracts.ts'

export type ImageReadScope
  = | { view: 'public' }
    | { view: 'mine', sessionToken: string }
    | { view: 'report', sessionToken: string, reportId: string }

export interface ImageSource {
  postId: string
  revision?: number
  imageIds: readonly string[]
  scope: ImageReadScope
}

export interface CommunityImageReadPort {
  download: (input: { postId: string, imageId: string, variant: CommunityImageVariant, scope: ImageReadScope }) => CommunityMediaRequest<string>
  preview: (input: { paths: string[], current: string, scope: ImageReadScope }) => Promise<void>
  release: (path: string) => void
}

export interface ImageTile {
  imageId: string
  path?: string
  status: 'loading' | 'ready' | 'failed'
  previewStatus?: 'loading' | 'failed'
}

interface Preview { tasks: CommunityMediaRequest<string>[], paths: Map<string, string>, loading: boolean, opened: boolean, hidden: boolean }

function sameScope(previous: ImageReadScope, current: ImageReadScope): boolean {
  return previous.view === current.view
    && (previous.view === 'public' || (current.view !== 'public' && previous.sessionToken === current.sessionToken))
    && (previous.view !== 'report' || (current.view === 'report' && previous.reportId === current.reportId))
}

function sameSource(previous: ImageSource, current: ImageSource): boolean {
  return previous.postId === current.postId && previous.revision === current.revision
    && sameScope(previous.scope, current.scope) && previous.imageIds.length === current.imageIds.length
    && previous.imageIds.every((id, index) => id === current.imageIds[index])
}

export function createCommunityImageGroup(port: CommunityImageReadPort, publish: (tiles: readonly ImageTile[]) => void) {
  let source: ImageSource | undefined
  let tiles: ImageTile[] = []
  let preview: Preview | undefined
  let visible = true
  const thumbnails = new Map<string, CommunityMediaRequest<string>>()

  function update(imageId: string, change: Partial<ImageTile>) {
    tiles = tiles.map(tile => tile.imageId === imageId ? { ...tile, ...change } : tile)
    publish(tiles)
  }

  function cancelThumbs() {
    for (const task of thumbnails.values()) {
      task.abort()
    }
    thumbnails.clear()
  }

  function closePreview() {
    const current = preview
    preview = undefined
    current?.tasks.forEach(task => task.abort())
    current?.paths.forEach(port.release)
    if (current?.loading) {
      const loading = tiles.find(tile => tile.previewStatus === 'loading')
      if (loading) {
        update(loading.imageId, { previewStatus: undefined })
      }
    }
  }

  function loadThumb(imageId: string) {
    if (!source || !visible || thumbnails.has(imageId)) {
      return
    }
    update(imageId, { status: 'loading' })
    const task = port.download({ postId: source.postId, imageId, variant: 'thumb', scope: source.scope })
    thumbnails.set(imageId, task)
    void task.promise.then((path) => {
      if (thumbnails.get(imageId) !== task) {
        port.release(path)
        return
      }
      thumbnails.delete(imageId)
      update(imageId, { status: 'ready', path })
    }, () => {
      if (thumbnails.get(imageId) === task) {
        thumbnails.delete(imageId)
        update(imageId, { status: 'failed' })
      }
    })
  }

  function resetTiles() {
    cancelThumbs()
    closePreview()
    const previous = tiles
    tiles = source?.imageIds.map(imageId => ({ imageId, status: 'loading' })) ?? []
    publish(tiles)
    for (const tile of previous) {
      if (tile.path) {
        port.release(tile.path)
      }
    }
  }

  function startThumbs() {
    tiles.filter(tile => tile.status === 'loading').forEach(tile => loadThumb(tile.imageId))
  }

  function setSource(next?: ImageSource) {
    if ((!source && !next) || (source && next && sameSource(source, next))) {
      return
    }
    source = next
    resetTiles()
    startThumbs()
  }

  function failedToRender({ imageId, path }: { imageId: string, path: string }) {
    if (tiles.some(tile => tile.imageId === imageId && tile.path === path)) {
      update(imageId, { status: 'failed', path: undefined, previewStatus: undefined })
      port.release(path)
    }
  }

  async function open(imageId: string) {
    const tile = tiles.find(item => item.imageId === imageId)
    if (!tile || !source || !visible || preview?.loading) {
      return
    }
    if (tile.status === 'failed') {
      loadThumb(imageId)
      return
    }
    if (tile.status !== 'ready') {
      return
    }
    const retry = preview && !preview.opened && tile.previewStatus === 'failed'
    if (!retry) {
      closePreview()
    }
    const { postId, scope } = source
    const current: Preview = preview ??= { tasks: [], paths: new Map(), loading: false, opened: false, hidden: false }
    current.loading = true
    update(imageId, { previewStatus: 'loading' })
    const loadIds = tiles.filter(item => item.status === 'ready' && (!retry || item.imageId === imageId)).map(item => item.imageId)
    await Promise.all(loadIds.map(async (id) => {
      const task = port.download({ postId, imageId: id, variant: 'full', scope })
      current.tasks.push(task)
      try {
        const path = await task.promise
        if (preview !== current) {
          port.release(path)
          return
        }
        current.paths.set(id, path)
        update(id, { previewStatus: undefined })
      }
      catch {
        if (preview === current) {
          update(id, { previewStatus: 'failed' })
        }
      }
    }))
    if (preview !== current) {
      return
    }
    current.loading = false
    current.tasks = []
    const selected = current.paths.get(imageId)
    if (!selected) {
      return
    }
    const paths = tiles.flatMap(({ imageId }) => {
      const path = current.paths.get(imageId)
      return path ? [path] : []
    })
    current.opened = true
    try {
      await port.preview({ paths, current: selected, scope })
    }
    catch {
      if (preview === current) {
        closePreview()
        update(imageId, { previewStatus: 'failed' })
      }
    }
  }

  function hide() {
    visible = false
    if (preview?.opened) {
      // 原生预览期间也可能触发页面隐藏，预览器仍在读本地文件。
      preview.hidden = true
      cancelThumbs()
      return true
    }
    else {
      resetTiles()
    }
    return false
  }

  function show() {
    visible = true
    const returnedFromPreview = preview?.hidden === true
    if (returnedFromPreview) {
      closePreview()
    }
    startThumbs()
    return returnedFromPreview
  }

  return { setSource, failedToRender, open, hide, show, closePreview, leave: () => setSource() }
}
