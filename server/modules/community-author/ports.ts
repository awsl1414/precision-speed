import type { PostRecord } from '../community/contracts.ts'

type AuthorPostHeader = Pick<PostRecord, 'postId' | 'ownerId' | 'title' | 'submittedAtMs' | 'revision'>

export type AuthorPostRecord = AuthorPostHeader & (
  { state: 'takenDown' }
  | (Pick<PostRecord, 'category' | 'body' | 'imageIds' | 'topics' | 'attachment'> & (
    { state: 'published', publishedAtMs: number }
    | { state: 'pending' }
    | {
      state: 'rejected' | 'reviewUnavailable'
      reviewIssues?: readonly unknown[]
      draftId?: string
    }
  ))
)

export type AuthorSortTuple = readonly [submittedAtMs: number, postId: string]

export interface AuthorPostScan {
  ownerId: string
  asOfMs: number
  after: AuthorSortTuple | null
  limit: number
}

export interface CommunityAuthorStore {
  getOwnedPost: (ownerId: string, postId: string) => Promise<AuthorPostRecord | null>
  scanOwnedPosts: (scan: AuthorPostScan) => Promise<{ tuples: readonly AuthorSortTuple[], hasMore: boolean }>
}

interface PublicContentCheck {
  postId: string
  ownerId: string
  revision: number
  imageIds: readonly string[]
  topicIds: readonly string[]
  hasAttachment: boolean
}

export interface VerifiedPublicContent {
  imageIds?: readonly string[]
  topicIds?: readonly string[]
  attachment?: true
}

export interface CommunityAuthorDependencies {
  store: CommunityAuthorStore
  now: () => number
  cursorSigningKey: Uint8Array
  scope: { appId: string, environmentId: string }
  verifyPublishedContent?: (current: Readonly<PublicContentCheck>) => Promise<VerifiedPublicContent>
  readBoundDraftId?: (current: Readonly<Omit<PublicContentCheck, 'topicIds' | 'hasAttachment'>>) => Promise<string | undefined>
}
