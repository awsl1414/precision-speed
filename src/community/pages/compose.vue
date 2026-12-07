<script setup lang="ts">
import type { ScoreAttachmentCandidate } from '../../features/community-author/score-attachment'
import type { TextareaEvent } from '../../features/community-hashtags/compose-body'
import type { BodyTopicTrigger, DraftTopicSelection } from '../../features/community-hashtags/index'
import type { CommunityImageSelectionFailure, CommunityImageSource, CommunityMediaSnapshot } from '../../features/community-media/index'
import type { CommunityCategory } from '../../features/community/index'
import { computed, nextTick, onLoad, onResize, onShow, onUnload, ref, watch } from 'wevu'
import ActionOverlay from '../../components/ActionOverlay.vue'
import AppHeader from '../../components/AppHeader.vue'
import BottomActionBar from '../../components/BottomActionBar.vue'
import AuthorDeleteAction from '../../features/community-author/AuthorDeleteAction.vue'
import { describeAuthorReadError } from '../../features/community-author/client'
import { authorStateLabels, isReviewFailure } from '../../features/community-author/contracts'
import { authorAccount, authorDrafts, canContinueAuthorPost, createAuthorDraft, createAuthorDraftSubmission, describeDraftTopicIssue, prepareAuthorDraft, restoreAuthorRevision } from '../../features/community-author/draft'
import { listScoreAttachments, presentConfirmedScoreAttachment, presentScoreAttachment } from '../../features/community-author/score-attachment'
import ScoreAttachmentCard from '../../features/community-author/ScoreAttachmentCard.vue'
import ScoreAttachmentPicker from '../../features/community-author/ScoreAttachmentPicker.vue'
import { communitySources } from '../../features/community-author/sources'
import { createComposeBodyInput } from '../../features/community-hashtags/compose-body'
import ComposeTopicPicker from '../../features/community-hashtags/ComposeTopicPicker.vue'
import { addDraftTopic, maxDraftTopics, prefillDraftTopic, removeDraftTopic, setPrimaryDraftTopic } from '../../features/community-hashtags/index'
import { resolveTopicComposePrefill } from '../../features/community-hashtags/public-runtime'
import { topicIdFromRoute } from '../../features/community-hashtags/topic-routing'
import { createComposeImages } from '../../features/community-media/compose-runtime'
import ComposeImagePreview from '../../features/community-media/ComposeImagePreview.vue'
import ComposeImages from '../../features/community-media/ComposeImages.vue'
import { retryableImageFailure } from '../../features/community-media/contracts.ts'
import { useCommunityImageGroup } from '../../features/community-media/read-runtime'
import { categoryLabels } from '../../features/community/index'
import { bindCommunityOwnership } from '../../features/community/ownership'
import { formatTextLimitHint, textLimits } from '../../features/community/text-draft'
import { hubHistoryResults, speedUnitPreference } from '../../features/history/runtime'
import IdentityLogin from '../../features/identity/IdentityLogin.vue'
import { useCommunityLoginPrompt } from '../../features/identity/use-community-login-prompt.ts'
import { goBack, openPage, selectTab, syncTabBar } from '../../platform/wechat/navigation'
import { readWindowLayout } from '../../platform/wechat/window-layout'

definePageJson({ navigationBarTitleText: '发布帖子', disableScroll: true })

const categories = Object.keys(categoryLabels) as CommunityCategory[]
const layout = ref(readWindowLayout())
const sheetTopInset = computed(() => layout.value.statusBarHeight + layout.value.navigationBarHeight)
const { identity } = communitySources
// 登录提示属于身份面，页面直接订阅；写入器的 `confirm` 不再转发提示。
const { prompt, login, cancelLogin, dispose: disposeLoginPrompt } = useCommunityLoginPrompt(identity)
const current = ref(createAuthorDraft(undefined, createComposeImages))
const draft = computed(() => current.value.text)
const titleLimitLabel = computed(() => formatTextLimitHint(draft.value.title, textLimits.title))
const bodyLimitLabel = computed(() => formatTextLimitHint(draft.value.body, textLimits.post))
const confirmationOpen = ref(false)
const busy = ref(false)
const error = ref('')
const navigating = ref(false)
const account = ref<string>()
const viewerToken = ref<string>()
const continuation = ref<'none' | 'loading' | 'ready' | 'missing'>('none')
const continuationMessage = ref('')
const imageSnapshot = ref<CommunityMediaSnapshot>()
const boundImages = useCommunityImageGroup()
const boundPaths = computed(() => {
  const paths: Record<string, string> = {}
  for (const { imageId, path } of boundImages.tiles.value) {
    if (path) {
      paths[imageId] = path
    }
  }
  return paths
})
const previewImages = computed(() => imageSnapshot.value?.images.map(image => ({
  localImageId: image.localImageId,
  path: image.status === 'bound' ? boundPaths.value[image.imageId] : image.path,
})) ?? [])
const restrictImages = computed(() => !!current.value.rejectedImageIds?.length)
const imageSourceOpen = ref(false)
const imagePermission = ref<CommunityImageSource>()
const imagePreviewIndex = ref(-1)
const replacementId = ref<string>()
const previewImageEditable = computed(() => {
  const image = imageSnapshot.value?.images[imagePreviewIndex.value]
  return !!image && (!restrictImages.value || image.status !== 'bound' || image.issue === true)
})
const stopUploadOpen = ref(false)
const imageSelectionMessages = ref<string[]>([])
const scrollTarget = ref('')
const uploading = computed(() => imageSnapshot.value?.status === 'uploading')
const selectingImages = computed(() => imageSnapshot.value?.status === 'selecting')
const failedImages = computed(() => imageSnapshot.value?.images.some(image => image.status === 'failed'))
// 「重试上传」是恢复手段，只能给还能重试的失败：版本未开启、自身缺陷、图被拒、未登录
// 都不是重试能解决的。只按「有失败」就让主按钮变成重试，等于先骗用户点一次。
const retryableImages = computed(() => imageSnapshot.value?.images.some(image => retryableImageFailure(image)) === true)
const imageOverlay = computed(() => imageSourceOpen.value || !!imagePermission.value || imagePreviewIndex.value >= 0)
const progressLabel = computed(() => `正在上传 ${imageSnapshot.value?.uploadedCount ?? 0} / ${imageSnapshot.value?.images.length ?? 0}`)
const alternateSource = computed(() => imagePermission.value === 'album' ? 'camera' : 'album')
const selectionErrors: Record<CommunityImageSelectionFailure, string> = {
  'too-large': '超过 20 MB，请重新选择。',
  'unsupported-format': '格式不支持，请选择 JPEG、PNG 或静态 WebP。',
  'damaged': '无法读取，请更换这张图片。',
  'processing-failed': '处理失败，请重新选择或更换图片。',
}
const recovering = computed(() => !!current.value.attempt)
const otherAccount = computed(() => current.value.ownerToken
  ? current.value.ownerToken !== viewerToken.value
  : !!account.value && !!current.value.owner && current.value.owner !== account.value)
const readOnly = computed(() => otherAccount.value || !!current.value.revisionMessage || (continuation.value !== 'none'
  && (continuation.value !== 'ready' || current.value.owner !== account.value)))
const retryingReview = computed(() => current.value.post?.state === 'reviewUnavailable' && !!current.value.retryInput)
let requested: { postId: string, revision: number, retry: boolean } | undefined
const result = computed(() => !readOnly.value && current.value.post
  && (!isReviewFailure(current.value.post) || (current.value.boundImageIds && current.value.post.revision !== requested?.revision))
  ? current.value.post
  : undefined)
const resultTitles = {
  pending: '帖子已提交',
  published: '帖子已发布',
  rejected: '图片未通过审核',
  reviewUnavailable: '图片暂无法审核',
  takenDown: '帖子已下架',
} as const
const currentPost = computed(() => current.value.post)
const revisionMessage = computed(() => current.value.revisionMessage)
const lockedSubmissionInput = computed(() => current.value.attempt?.command.input ?? current.value.retryInput)
const confirmationImageCount = computed(() => lockedSubmissionInput.value?.imageIds.length ?? imageSnapshot.value?.images.length ?? 0)
const confirmationVisibility = computed(() => confirmationImageCount.value
  ? '图片通过审核后，社区用户可看到这篇帖子。'
  : '发布后，社区用户可看到这篇帖子。')
const pendingReceipt = ref<{ title: string, imageCount: number }>()
const receiptCover = computed(() => previewImages.value[0]?.path)
const receiptOtherImages = computed(() => previewImages.value.slice(1))
const scoreIssue = computed(() => current.value.scoreIssue)
const hasConfirmedAttachment = computed(() => !!current.value.confirmedAttachment)
// 附件当前不可随帖发布时由装配层给出的说明（见 community-author/sources）。
// 页面只展示这个事实，不按后端来源判断功能是否显示：入口照常可用。
const scoreUnavailable = communitySources.scoreAttachmentNotice
const topics = computed(() => current.value.topics ?? [])
const topicRows = computed(() => topics.value.map((topic, index) => ({
  ...topic,
  primary: index === 0,
  issue: describeDraftTopicIssue(current.value, topic),
})))
const topicsFull = computed(() => topics.value.length >= maxDraftTopics)
const topicLimitMessage = '已选满 5 个，移除后可以继续添加。'
const topicCountLabel = computed(() => `${topics.value.length} / ${maxDraftTopics}`)
const topicAddLabel = computed(() => topics.value.length ? '＋ 继续添加' : '＃ 关联话题')
const pickerOpen = ref(false)
const pickerQuery = ref('')
const pickerFromBody = ref(false)
const managingTopicIndex = ref<number>()
const managingTopic = computed(() => managingTopicIndex.value === undefined ? undefined : topicRows.value[managingTopicIndex.value])
const managingTopicOpen = computed(() => !!managingTopic.value)
const managingTopicTitle = computed(() => managingTopic.value ? `#${managingTopic.value.displayName}` : '')
const canSetPrimary = computed(() => managingTopic.value?.primary === false)
const prefillState = ref<'idle' | 'loading' | 'error'>('idle')
const prefillPending = computed(() => prefillState.value === 'loading')
const prefillFailed = computed(() => prefillState.value === 'error')
const unit = ref(speedUnitPreference.getUnit())
const scoreOverlay = ref<'picker' | 'preview'>()
const scoreCandidates = ref<readonly ScoreAttachmentCandidate[]>([])
const scoreReadFailed = ref(false)
const scoreRows = computed(() => scoreCandidates.value.map(record => presentScoreAttachment(record, unit.value)))
const selectedScore = computed(() => current.value.confirmedAttachment
  ? presentConfirmedScoreAttachment(current.value.confirmedAttachment, unit.value)
  : current.value.scoreAttachment && presentScoreAttachment(current.value.scoreAttachment, unit.value))
const editLocked = computed(() => recovering.value || busy.value || confirmationOpen.value || readOnly.value || !!result.value)
const formLocked = computed(() => editLocked.value || pickerOpen.value || managingTopicOpen.value || imageOverlay.value
  || selectingImages.value || !!scoreOverlay.value || navigating.value)
const topicsLocked = computed(() => formLocked.value || prefillPending.value)
const pristine = computed(() => !currentPost.value && !recovering.value && !draft.value.category && !draft.value.title && !draft.value.body
  && !topics.value.length && !imageSnapshot.value?.images.length && !selectedScore.value)
const publishDisabled = computed(() => pristine.value || busy.value || confirmationOpen.value || imageOverlay.value || selectingImages.value
  || pickerOpen.value || managingTopicOpen.value || prefillPending.value || !!scoreOverlay.value || navigating.value)
const bodyEventsAllowed = computed(() => !editLocked.value && !managingTopicOpen.value && !imageOverlay.value
  && !selectingImages.value && !scoreOverlay.value && !navigating.value && (!pickerOpen.value || pickerFromBody.value))
const bodyFocused = ref(false)
const bodyCursor = ref(-1)
const bodyInput = createComposeBodyInput()

let prefillTopicId: string | undefined
let mayResume = true
let unloaded = false
let leavingForSpeed = false
let unsubscribeImages: (() => void) | undefined
function closeImageOverlay() {
  imageSourceOpen.value = false
  imagePermission.value = undefined
  imagePreviewIndex.value = -1
  replacementId.value = undefined
  syncTabBar()
}

const viewer = bindCommunityOwnership(identity, (token) => {
  viewerToken.value = token
  account.value = token ? authorAccount(identity) : undefined
  if (current.value.ownerToken && current.value.ownerToken !== token) {
    boundImages.leave()
    current.value.images?.cancelUpload()
    closeImageOverlay()
  }
  imageSnapshot.value = current.value.images?.getSnapshot()
})

const confirmation = communitySources.confirmations(() => {})
const submission = createAuthorDraftSubmission({ identity, author: communitySources.author, confirmation, retain: authorDrafts.retain })

function bindImages() {
  unsubscribeImages?.()
  const media = current.value.images
  imageSnapshot.value = media?.getSnapshot()
  imageSelectionMessages.value = []
  unsubscribeImages = media?.subscribe((snapshot) => {
    imageSnapshot.value = snapshot
    if (snapshot.status === 'uploading' && confirmationOpen.value) {
      confirmationOpen.value = false
      scrollTarget.value = 'compose-image-section'
      syncTabBar()
    }
    if (snapshot.status !== 'uploading') {
      stopUploadOpen.value = false
    }
  })
}

bindImages()

function restoreDraft(saved: typeof current.value) {
  if (current.value.draftId !== saved.draftId) {
    current.value.images?.discard()
  }
  current.value = saved
  bindImages()
  bodyInput.reset(saved.text.body)
}

async function loadRevision(owner: string | undefined, token: string | undefined, expected: NonNullable<typeof requested>) {
  continuation.value = 'loading'
  continuationMessage.value = ''
  try {
    if (!owner || !token) {
      continuationMessage.value = '请使用原微信账号重新登录。'
      return
    }
    const { postId, revision } = expected
    const post = await communitySources.author.myPost(postId, token)
    if (unloaded) {
      return
    }
    if (!viewer.matches(token)) {
      continuationMessage.value = '请使用原微信账号重新登录。'
      return
    }
    if (post.state === 'takenDown' || post.revision !== revision || !isReviewFailure(post)) {
      continuationMessage.value = post.state === 'takenDown' ? '帖子已下架。' : '帖子状态已变化，请返回「我的发帖」查看。'
      return
    }
    let legacy = authorDrafts.forPost(owner, postId, revision, token)
    if (legacy && !post.revisionDraft) {
      const { post: currentPost } = await communitySources.author.draftStatus(legacy.draftId, token)
      if (currentPost?.postId !== postId || currentPost.revision !== revision || currentPost.state !== post.state) {
        legacy = undefined
      }
    }
    if (unloaded) {
      return
    }
    if (!viewer.matches(token)) {
      continuationMessage.value = '请使用原微信账号重新登录。'
      return
    }
    const saved = canContinueAuthorPost(post, legacy) && restoreAuthorRevision(post, owner, token, createComposeImages, legacy)
    if (!saved) {
      continuationMessage.value = '暂时无法恢复原草稿，请稍后重试。'
      return
    }
    restoreDraft(saved)
    boundImages.setSource({ postId, revision, imageIds: post.imageIds, scope: { view: 'mine', sessionToken: token } })
    continuation.value = 'ready'
    authorDrafts.retain(saved)
    if (expected.retry && post.state === 'reviewUnavailable') {
      confirmationOpen.value = true
      syncTabBar(true)
    }
  }
  catch (error) {
    continuationMessage.value = describeAuthorReadError(error)
  }
  finally {
    if (!unloaded && continuation.value === 'loading') {
      continuation.value = 'missing'
    }
  }
}

async function resume() {
  const session = await identity.refreshSession()
  if (unloaded || !mayResume) {
    return
  }
  const owner = session.status === 'valid' ? authorAccount(identity) : undefined
  const token = identity.currentCredential()?.sessionToken
  if (requested) {
    mayResume = false
    await loadRevision(owner, token, requested)
  }
  else if (!prefillTopicId && current.value.text.category === '' && !current.value.text.title && !current.value.text.body) {
    const saved = authorDrafts.takeSpeedDraft(owner, token) ?? authorDrafts.unresolved(owner, token)
    if (saved) {
      restoreDraft(saved)
    }
  }
  mayResume = false
}

async function prefill() {
  if (!prefillTopicId || prefillPending.value) {
    return
  }
  if (topicsFull.value) {
    wx.showToast({ title: topicLimitMessage, icon: 'none' })
    return
  }
  prefillState.value = 'loading'
  try {
    const topic = await resolveTopicComposePrefill({ topicId: prefillTopicId })
    if (unloaded) {
      return
    }
    if (topic) {
      current.value.topics = prefillDraftTopic(topics.value, topic).topics
    }
    prefillState.value = 'idle'
  }
  catch {
    if (!unloaded) {
      prefillState.value = 'error'
    }
  }
}

onLoad((options) => {
  if (options?.postId) {
    requested = { postId: options.postId, revision: Number(options.revision), retry: options.retry === '1' }
    continuation.value = 'loading'
  }
  else {
    prefillTopicId = topicIdFromRoute(options)
    if (prefillTopicId) {
      void prefill()
    }
  }
})
onShow(() => {
  layout.value = readWindowLayout()
  unit.value = speedUnitPreference.getUnit()
  void refreshScores()
  if (mayResume) {
    void resume()
  }
})
onResize(() => {
  layout.value = readWindowLayout()
})
// 登录提示是独立的覆盖层：`covered` 只盖住页面内容，tab 栏显隐仍由 `syncTabBar` 控制。
// 提示出现/消失与确认弹层同权参与；卸载后订阅已解除，这里再按 `unloaded` 兜一层。
watch(prompt, () => {
  if (unloaded) {
    return
  }
  syncTabBar(!!prompt.value || confirmationOpen.value)
})
onUnload(() => {
  unloaded = true
  confirmation.dispose()
  disposeLoginPrompt()
  unsubscribeImages?.()
  if (leavingForSpeed || current.value.attempt || current.value.post) {
    current.value.images?.cancelUpload()
    authorDrafts.retain(current.value)
  }
  else {
    current.value.images?.discard()
  }
  viewer.dispose()
})

function edit(field: 'category' | 'title', value: string) {
  if (formLocked.value) {
    return
  }
  mayResume = false
  if (field === 'category') {
    draft.value.category = value as CommunityCategory
  }
  else {
    draft.value[field] = value
  }
  error.value = ''
}

function openTopicPicker(trigger?: BodyTopicTrigger) {
  if (topicsLocked.value || topicsFull.value) {
    if (trigger) {
      bodyInput.finish('cancel')
    }
    if (topicsFull.value) {
      wx.showToast({ title: topicLimitMessage, icon: 'none' })
    }
    return
  }
  mayResume = false
  bodyFocused.value = false
  pickerQuery.value = trigger?.query ?? ''
  pickerFromBody.value = !!trigger
  pickerOpen.value = true
  syncTabBar(true)
}

function updateBody(update: ReturnType<typeof bodyInput.input>) {
  if (!update) {
    return
  }
  mayResume = false
  draft.value.body = update.body
  error.value = ''
  if (update.trigger) {
    if (pickerOpen.value) {
      pickerQuery.value = update.trigger.query
    }
    else {
      openTopicPicker(update.trigger)
    }
  }
}

function onBodyInput(event: TextareaEvent) {
  if (bodyEventsAllowed.value) {
    mayResume = false
    updateBody(bodyInput.input(event.detail))
  }
}

function onBodyCompositionStart() {
  if (bodyEventsAllowed.value) {
    mayResume = false
    bodyInput.compositionStart()
  }
}

function onBodyCompositionEnd(event: TextareaEvent) {
  if (!editLocked.value) {
    updateBody(bodyInput.compositionEnd(event.detail, bodyEventsAllowed.value))
  }
}

function onBodyFocus() {
  bodyFocused.value = !formLocked.value
}

function onBodyBlur(event: TextareaEvent) {
  bodyFocused.value = false
  if (!editLocked.value) {
    updateBody(bodyInput.blur(event.detail))
  }
}

async function closeTopicPicker(decision: 'select' | 'cancel') {
  if (!pickerOpen.value) {
    return
  }
  const snapshot = bodyInput.finish(decision)
  if (snapshot) {
    draft.value.body = snapshot.body
    bodyCursor.value = snapshot.cursor ?? -1
  }
  pickerOpen.value = false
  pickerFromBody.value = false
  syncTabBar()
  await nextTick()
  if (snapshot && !unloaded && !formLocked.value) {
    bodyFocused.value = true
  }
}

function selectTopic(selection: DraftTopicSelection) {
  if (!pickerOpen.value || editLocked.value) {
    return
  }
  const added = addDraftTopic(topics.value, selection)
  if (added.status === 'limit' || added.status === 'invalid') {
    wx.showToast({ title: added.status === 'limit' ? topicLimitMessage : '无法关联这个话题', icon: 'none' })
    return
  }
  current.value.topics = added.topics
  error.value = ''
  void closeTopicPicker('select')
}

function openTopicActions(index: number) {
  if (!topicsLocked.value && topicRows.value[index]) {
    managingTopicIndex.value = index
    syncTabBar(true)
  }
}

function closeTopicActions() {
  managingTopicIndex.value = undefined
  syncTabBar()
}

function editTopic(action: 'primary' | 'remove') {
  const index = managingTopicIndex.value
  if (index === undefined || editLocked.value) {
    return
  }
  mayResume = false
  current.value.topics = action === 'primary' ? setPrimaryDraftTopic(topics.value, index) : removeDraftTopic(topics.value, index)
  error.value = ''
  closeTopicActions()
}

function openImageSources() {
  if (formLocked.value || restrictImages.value || !imageSnapshot.value?.remaining) {
    return
  }
  mayResume = false
  bodyFocused.value = false
  imageSourceOpen.value = true
  syncTabBar(true)
}

async function selectImages(source: CommunityImageSource) {
  const media = current.value.images
  if (!media || editLocked.value || selectingImages.value || (!imageSourceOpen.value && !imagePermission.value)) {
    return
  }
  const replace = replacementId.value
  closeImageOverlay()
  const selection = await media.select(source, replace)
  if (unloaded) {
    return
  }
  if (selection.status === 'permission-denied') {
    replacementId.value = replace
    imagePermission.value = source
    syncTabBar(true)
  }
  else if (selection.status === 'added') {
    imageSelectionMessages.value = selection.issues.map(({ index, reason }) => `第 ${index + 1} 张未添加，${selectionErrors[reason]}`)
    error.value = ''
  }
  else if (selection.status === 'selection-failed') {
    imageSelectionMessages.value = ['暂时无法选择图片，请重试或换一种方式。']
  }
}

function changeImagePreview(index: number) {
  if (imagePreviewIndex.value >= 0 && index >= 0 && index < (imageSnapshot.value?.images.length ?? 0)) {
    imagePreviewIndex.value = index
  }
}

function previewImage(localImageId: string) {
  if (formLocked.value) {
    return
  }
  const index = imageSnapshot.value?.images.findIndex(image => image.localImageId === localImageId) ?? -1
  if (index >= 0) {
    bodyFocused.value = false
    imagePreviewIndex.value = index
    syncTabBar(true)
  }
}

function editImage(action: 'cover' | 'remove') {
  const media = current.value.images
  const image = imageSnapshot.value?.images[imagePreviewIndex.value]
  if (editLocked.value || !media || !image) {
    return
  }
  const changed = action === 'cover' ? media.moveToCover(image.localImageId) : media.remove(image.localImageId)
  if (changed) {
    error.value = ''
    closeImageOverlay()
  }
}

function replaceImage() {
  const image = imageSnapshot.value?.images[imagePreviewIndex.value]
  if (!editLocked.value && previewImageEditable.value && image) {
    replacementId.value = image.localImageId
    imagePreviewIndex.value = -1
    imageSourceOpen.value = true
  }
}

function confirmStopUpload() {
  stopUploadOpen.value = false
  current.value.images?.cancelUpload()
  syncTabBar()
}

// 附件选择器的数据源是 Hub 的 `GET /me/results`：只有已上报成功的私存成绩才有 `resultId`，
// 本机历史里的记录在客户端拿不到这个 ID，本来就无法被引用（#139）。
let scoreReadVersion = 0
async function refreshScores() {
  const version = ++scoreReadVersion
  const records = await listScoreAttachments(hubHistoryResults)
  if (unloaded || version !== scoreReadVersion) {
    return
  }
  scoreReadFailed.value = records.status === 'read-failed'
  scoreCandidates.value = records.status === 'ready' ? records.value : []
}

function openScorePicker() {
  void refreshScores()
  scoreOverlay.value = 'picker'
  syncTabBar(true)
}

function openScoreAttachment() {
  if (formLocked.value || current.value.confirmedAttachment) {
    return
  }
  mayResume = false
  bodyFocused.value = false
  if (selectedScore.value) {
    scoreOverlay.value = 'preview'
    syncTabBar(true)
  }
  else {
    openScorePicker()
  }
}

function closeScoreOverlay() {
  scoreOverlay.value = undefined
  scoreCandidates.value = []
  syncTabBar()
}

function editScoreAttachment(record?: ScoreAttachmentCandidate) {
  current.value.scoreAttachment = record
  current.value.scoreIssue = undefined
  error.value = ''
  closeScoreOverlay()
}

function selectScore(id: string) {
  if (scoreOverlay.value === 'picker' && !editLocked.value) {
    const record = scoreCandidates.value.find(candidate => candidate.report.resultId === id)
    if (id === current.value.scoreAttachment?.report.resultId) {
      closeScoreOverlay()
    }
    else if (record) {
      editScoreAttachment(record)
    }
  }
}

function removeScore() {
  if (scoreOverlay.value === 'preview' && !editLocked.value) {
    editScoreAttachment()
  }
}

async function goToSpeed() {
  if (navigating.value || scoreOverlay.value !== 'picker' || scoreCandidates.value.length || scoreReadFailed.value) {
    return
  }
  navigating.value = true
  leavingForSpeed = true
  const rollback = authorDrafts.pauseForSpeed(current.value)
  closeScoreOverlay()
  try {
    await selectTab('speed')
  }
  catch {
    leavingForSpeed = false
    rollback()
    openScorePicker()
    wx.showToast({ title: '暂无法前往测速，请重试', icon: 'none' })
  }
  finally {
    navigating.value = false
  }
}

function prepare() {
  if (publishDisabled.value || confirmationOpen.value || result.value || readOnly.value) {
    return
  }
  mayResume = false
  const validation = prepareAuthorDraft(current.value)
  if ('error' in validation) {
    error.value = validation.error
    // 校验提示是滚动区最后一个节点，不滚过去点完「发布」就没有任何可见反馈。
    // 提示节点和这个目标 id 落在同一次 setData 里，宿主仍按新渲染的节点滚动。
    scrollTarget.value = 'compose-error'
    return
  }
  if (!recovering.value) {
    error.value = ''
  }
  scrollTarget.value = ''
  confirmationOpen.value = true
  syncTabBar(true)
}

function closeConfirmation() {
  if (!busy.value) {
    confirmationOpen.value = false
    syncTabBar()
  }
}

async function openResult() {
  const post = result.value
  if (navigating.value || !post) {
    return
  }
  navigating.value = true
  try {
    const path = post.state === 'published' ? 'community/pages/detail' : 'community/pages/mine'
    await wx.redirectTo({ url: `/${path}?postId=${encodeURIComponent(post.postId)}` })
  }
  catch {
    wx.showToast({ title: '暂时无法打开帖子，请重试', icon: 'none' })
  }
  finally {
    navigating.value = false
  }
}

async function openMine() {
  try {
    await openPage({ path: 'community/pages/mine' })
  }
  catch {
    wx.showToast({ title: '暂无法打开我的发帖，请重试', icon: 'none' })
  }
}

async function returnToCommunity() {
  try {
    await selectTab('community')
  }
  catch {
    wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
  }
}

function postRemoved() {
  current.value.revisionMessage = '帖子已删除。'
  boundImages.leave()
  void openMine()
}

function retryRevisionLoad() {
  mayResume = true
  void resume()
}

async function publish() {
  if (!confirmationOpen.value || busy.value || readOnly.value) {
    return
  }
  // 回执只返回帖子状态和版本；查证或原样重审以原提交输入为准，而非表单尚存的内容。
  const receipt = {
    title: lockedSubmissionInput.value?.title ?? draft.value.title.trim(),
    imageCount: confirmationImageCount.value,
  }
  busy.value = true
  try {
    const message = await submission.submit(current.value)
    if (unloaded) {
      return
    }
    if (result.value?.state === 'pending') {
      pendingReceipt.value = receipt
    }
    if (current.value.revisionMessage || current.value.post?.state === 'takenDown') {
      boundImages.leave()
    }
    if (message && message === current.value.scoreIssue) {
      confirmationOpen.value = false
      // 指向文案自身：指向 section 顶部时，较长的测速记录卡片会把文案继续顶到可视区外。
      scrollTarget.value = 'compose-score-issue'
      syncTabBar()
    }
    else {
      error.value = message
    }
  }
  finally {
    busy.value = false
  }
  if (result.value) {
    closeConfirmation()
    wx.showToast({ title: authorStateLabels[result.value.state], icon: 'none' })
    if (result.value.state !== 'pending') {
      void openResult()
    }
  }
}

async function back() {
  if (scoreOverlay.value) {
    closeScoreOverlay()
    return
  }
  if (pickerOpen.value) {
    await closeTopicPicker('cancel')
    return
  }
  if (managingTopicOpen.value) {
    closeTopicActions()
    return
  }
  if (stopUploadOpen.value) {
    stopUploadOpen.value = false
    return
  }
  if (uploading.value) {
    stopUploadOpen.value = true
    return
  }
  if (imageOverlay.value) {
    closeImageOverlay()
    return
  }
  if (confirmationOpen.value) {
    closeConfirmation()
    return
  }
  if (!busy.value && !navigating.value) {
    try {
      await goBack('community')
    }
    catch {
      wx.showToast({ title: '暂无法返回社区，请重试', icon: 'none' })
    }
  }
}
</script>

<template>
  <view class="ps-theme community-page">
    <AppHeader :title="result || retryingReview ? '发帖结果' : '发布帖子'" :layout="layout" show-back @back="back">
      <template #actions>
        <button v-if="account && result?.state !== 'pending'" class="community-more compose-mine" :disabled="busy" @tap="openMine">
          我的发帖
        </button>
      </template>
    </AppHeader>

    <scroll-view class="community-page__scroll" :scroll-into-view="scrollTarget" scroll-y>
      <view v-if="result" class="community-page__content compose-form">
        <view class="compose-result">
          <text class="community-author-state" :data-state="result.state">{{ authorStateLabels[result.state] }}</text>
          <text class="compose-result__title">{{ resultTitles[result.state] }}</text>
          <template v-if="result.state === 'pending'">
            <text class="compose-receipt__post-title">{{ pendingReceipt?.title }}</text>
            <text class="compose-result__hint">帖子暂未公开。图片通过审核后，社区用户才可看到。</text>
          </template>
        </view>
        <template v-if="result.state === 'pending'">
          <view v-if="pendingReceipt?.imageCount" class="compose-receipt__media" aria-label="已提交的图片">
            <view class="compose-receipt__cover">
              <view class="compose-receipt__cover-frame" aria-hidden="true">
                <image v-if="receiptCover" class="compose-receipt__cover-image" :src="receiptCover" mode="aspectFill" />
              </view>
              <view>
                <text class="compose-receipt__count">首图 · {{ pendingReceipt.imageCount }} 张图片</text>
                <text class="compose-receipt__visibility">仅自己可见</text>
              </view>
            </view>
            <view v-if="receiptOtherImages.length" class="compose-receipt__images">
              <image v-for="photo in receiptOtherImages" :key="photo.localImageId" class="compose-receipt__image" :src="photo.path" mode="aspectFill" />
            </view>
          </view>
          <view v-if="topicRows.length" class="compose-receipt__topics">
            <text v-for="topic in topicRows" :key="topic.normalizedName" class="compose-receipt__topic">#{{ topic.displayName }}</text>
          </view>
          <AuthorDeleteAction :post="result" :top-inset="sheetTopInset" :bottom-inset="layout.bottomInset" @removed="postRemoved" />
        </template>
      </view>
      <view v-else-if="readOnly" class="community-page__content compose-form">
        <text>{{ continuation === 'loading' ? '正在查找草稿…' : otherAccount ? '请使用原微信账号重新登录。' : revisionMessage || continuationMessage }}</text>
        <button v-if="continuation === 'missing'" class="community-more" @tap="retryRevisionLoad">重试</button>
      </view>
      <view v-else-if="retryingReview" class="community-page__content compose-form">
        <view class="compose-result">
          <text class="community-author-state" data-state="reviewUnavailable">审核暂不可用</text>
          <text class="compose-result__title">图片暂无法审核</text>
          <text class="compose-result__hint">原有文字、配图顺序和已确认的测速记录会随同一篇帖子重提。</text>
        </view>
        <text v-if="error && !confirmationOpen" id="compose-error" class="compose-form__error" role="alert">{{ error }}</text>
      </view>
      <view v-else class="community-page__content compose-form">
        <text class="compose-form__label">分类</text>
        <view class="compose-form__categories">
          <button
            v-for="category in categories"
            :key="category"
            class="compose-form__category"
            :class="{ 'compose-form__category--selected': draft.category === category }"
            :aria-pressed="draft.category === category"
            :disabled="formLocked"
            @tap="edit('category', category)"
          >
            {{ categoryLabels[category] }}
          </button>
        </view>

        <view class="compose-field-header">
          <text class="compose-form__label">标题</text>
          <text class="compose-form__hint compose-form__limit">{{ titleLimitLabel }}</text>
        </view>
        <input
          class="compose-form__input"
          :aria-label="`帖子标题，最多 ${textLimits.title} 字`"
          placeholder="概括你想讨论的问题"
          :value="draft.title"
          :maxlength="-1"
          :disabled="formLocked"
          @input="edit('title', $event.detail.value)"
        >

        <text class="compose-form__label">正文</text>
        <textarea
          class="compose-form__body"
          aria-label="帖子正文"
          placeholder="描述使用场景、遇到的问题或已经试过的方法"
          :value="draft.body"
          :maxlength="-1"
          :disabled="formLocked"
          :focus="bodyFocused"
          :cursor="bodyCursor"
          :selection-start="bodyCursor"
          :selection-end="bodyCursor"
          :show-confirm-bar="false"
          @focus="onBodyFocus"
          @blur="onBodyBlur"
          @input="onBodyInput"
          @compositionstart="onBodyCompositionStart"
          @compositionend="onBodyCompositionEnd"
        />
        <text class="compose-form__hint compose-form__limit">{{ bodyLimitLabel }}</text>

        <view class="compose-topics">
          <view class="compose-topics__header">
            <text class="compose-form__label">话题</text>
            <text class="compose-topics__count">{{ topicCountLabel }}</text>
          </view>
          <view class="compose-topics__list">
            <view v-for="(topic, index) in topicRows" :key="topic.normalizedName" class="compose-topics__item">
              <button
                class="compose-topics__chip"
                :class="{ 'compose-topics__chip--primary': topic.primary, 'compose-topics__chip--issue': topic.issue }"
                :disabled="topicsLocked"
                @tap="openTopicActions(index)"
              >
                <text class="compose-topics__name">#{{ topic.displayName }}</text>
                <text v-if="topic.primary" class="compose-topics__primary">主</text>
              </button>
              <text v-if="topic.issue" class="compose-topics__issue" role="alert">{{ topic.issue }}</text>
            </view>
            <button
              v-if="!topicsFull"
              class="compose-topics__add"
              :class="{ 'compose-topics__add--empty': topicRows.length === 0 }"
              :disabled="topicsLocked"
              @tap="openTopicPicker()"
            >
              {{ topicAddLabel }}
            </button>
          </view>
          <text v-if="topicsFull" class="compose-topics__count">{{ topicLimitMessage }}</text>
          <text v-else class="compose-topics__count">也可在正文中输入 #</text>
          <text v-if="prefillPending" class="compose-topics__count">正在获取话题…</text>
          <view v-if="prefillFailed" class="compose-topics__notice">
            <text class="compose-topics__issue" role="alert">暂时无法预填话题。</text>
            <button class="community-more compose-topics__retry" :disabled="formLocked" @tap="prefill">
              重试
            </button>
          </view>
        </view>

        <view v-if="imageSnapshot" id="compose-image-section">
          <ComposeImages
            :snapshot="imageSnapshot"
            :disabled="formLocked"
            :selection-messages="imageSelectionMessages"
            :bound-paths="boundPaths"
            :restrict-changes="restrictImages"
            @add="openImageSources"
            @preview="previewImage"
          />
          <text v-if="failedImages" class="compose-images-retained">草稿已保留。</text>
        </view>
        <view id="compose-score-section" class="compose-score">
          <button v-if="!hasConfirmedAttachment && scoreCandidates.length" class="compose-score__entry" :disabled="formLocked" @tap="openScoreAttachment">
            <text>{{ selectedScore ? '测速记录' : '添加测速记录' }}</text>
            <text class="compose-score__entry-hint">{{ selectedScore ? '查看' : '选填' }} ›</text>
          </button>
          <ScoreAttachmentCard v-if="selectedScore" :record="selectedScore" :unavailable="scoreUnavailable" />
          <text v-if="scoreIssue" id="compose-score-issue" class="compose-form__error" role="alert">{{ scoreIssue }}</text>
        </view>
        <text v-if="error && !confirmationOpen" id="compose-error" class="compose-form__error" role="alert">{{ error }}</text>
      </view>
    </scroll-view>

    <BottomActionBar v-if="result?.state === 'pending'" :bottom-inset="layout.bottomInset">
      <view class="compose-receipt__actions">
        <button class="compose-outline-action" @tap="returnToCommunity">返回社区</button>
        <button class="community-primary compose-action" @tap="openMine">查看我的发帖</button>
      </view>
    </BottomActionBar>
    <BottomActionBar v-else-if="!readOnly" :bottom-inset="layout.bottomInset">
      <button v-if="result" class="community-primary compose-action" :disabled="navigating" @tap="openResult">
        {{ result.state === 'published' ? '查看帖子' : '查看发帖详情' }}
      </button>
      <view v-else-if="uploading" class="compose-upload-actions">
        <button class="community-primary compose-action" disabled>{{ progressLabel }}</button>
        <button class="community-more compose-upload-actions__stop" @tap="stopUploadOpen = true">停止上传</button>
      </view>
      <button v-else class="community-primary compose-action" :disabled="publishDisabled" @tap="prepare">
        {{ busy && !confirmationOpen ? '正在提交…' : recovering ? '确认提交状态' : retryingReview ? '原样重提' : retryableImages ? '重试上传' : currentPost ? '重新提交' : '发布' }}
      </button>
      <AuthorDeleteAction
        v-if="currentPost"
        :post="currentPost"
        :disabled="busy || confirmationOpen || recovering"
        :top-inset="sheetTopInset"
        :bottom-inset="layout.bottomInset"
        @removed="postRemoved"
      />
    </BottomActionBar>

    <ScoreAttachmentPicker
      v-if="scoreOverlay === 'picker'"
      :records="scoreRows"
      :read-failed="scoreReadFailed"
      :selected-id="selectedScore?.id"
      :notice="scoreUnavailable"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      @close="closeScoreOverlay"
      @retry="refreshScores"
      @select="selectScore"
      @speed="goToSpeed"
    />
    <ActionOverlay
      :open="scoreOverlay === 'preview'"
      kind="sheet"
      title="测速记录"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      close-label="返回草稿"
      confirm-label="更换记录"
      @close="closeScoreOverlay"
      @confirm="openScorePicker"
    >
      <ScoreAttachmentCard v-if="selectedScore" :record="selectedScore" preview />
      <button class="community-more compose-score__remove" @tap="removeScore">
        移除测速记录
      </button>
    </ActionOverlay>
    <ComposeTopicPicker
      v-if="pickerOpen"
      :initial-query="pickerQuery"
      :focus-search="pickerFromBody"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      @close="closeTopicPicker('cancel')"
      @select="selectTopic"
    />
    <ActionOverlay
      :open="managingTopicOpen"
      kind="sheet"
      :title="managingTopicTitle"
      dismiss-label="关闭"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      @close="closeTopicActions"
    >
      <button v-if="canSetPrimary" class="community-primary compose-topics__manage" @tap="editTopic('primary')">
        设为主话题
      </button>
      <button class="compose-outline-action compose-topics__remove" @tap="editTopic('remove')">
        移除关联
      </button>
    </ActionOverlay>

    <ActionOverlay
      :open="imageSourceOpen"
      kind="sheet"
      title="添加图片"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      close-label="取消"
      close-tone="text"
      hide-dismiss
      @close="closeImageOverlay"
    >
      <view class="compose-image-sources">
        <button class="compose-outline-action" @tap="selectImages('album')">从相册选择</button>
        <button class="compose-outline-action" @tap="selectImages('camera')">拍照</button>
      </view>
    </ActionOverlay>
    <ActionOverlay
      :open="!!imagePermission"
      kind="sheet"
      :title="imagePermission === 'album' ? '无法访问相册' : '无法访问相机'"
      :description="imagePermission === 'album' ? '可以使用相机拍照，已填内容会保留。' : '可以从相册选择，已填内容会保留。'"
      :confirm-label="imagePermission === 'album' ? '使用相机' : '从相册选择'"
      close-label="返回草稿"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      hide-dismiss
      stacked-actions
      @close="closeImageOverlay"
      @confirm="selectImages(alternateSource)"
    />
    <ComposeImagePreview
      v-if="imageSnapshot && imagePreviewIndex >= 0 && !readOnly"
      :images="previewImages"
      :index="imagePreviewIndex"
      :layout="layout"
      :editable="previewImageEditable"
      :restrict-changes="restrictImages"
      :replaceable="restrictImages"
      @close="closeImageOverlay"
      @change="changeImagePreview"
      @cover="editImage('cover')"
      @remove="editImage('remove')"
      @replace="replaceImage"
    />
    <ActionOverlay
      :open="stopUploadOpen"
      kind="sheet"
      title="停止本次上传？"
      description="返回后仍可编辑草稿，已选图片会保留。"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      :close-on-backdrop="false"
      close-label="停止并返回草稿"
      confirm-label="继续等待"
      hide-dismiss
      stacked-actions
      @close="confirmStopUpload"
      @confirm="stopUploadOpen = false"
    />
    <ActionOverlay
      :open="confirmationOpen && !readOnly"
      kind="sheet"
      :title="recovering ? '确认提交状态' : retryingReview ? '原样重提审核？' : '确认发布'"
      :description="recovering ? '先查询原草稿的提交结果，必要时重传原请求。' : retryingReview ? '沿用原帖、已绑定图片及测速记录。' : undefined"
      :busy="busy"
      :covered="!!prompt"
      :bottom-inset="layout.bottomInset"
      :top-inset="sheetTopInset"
      :close-on-backdrop="false"
      :close-label="retryingReview ? '取消' : '返回草稿'"
      :confirm-label="busy ? '处理中…' : recovering ? '查询提交状态' : retryingReview ? '确认重提' : '确认发布'"
      :confirm-tone="retryingReview && !recovering ? 'outline' : 'primary'"
      :stacked-actions="!recovering && !retryingReview"
      :hide-dismiss="!recovering && !retryingReview"
      @close="closeConfirmation"
      @confirm="publish"
    >
      <view v-if="!retryingReview || recovering" class="compose-preview">
        <text class="compose-preview__category">{{ draft.category ? categoryLabels[draft.category] : '' }}</text>
        <text class="compose-preview__title">{{ draft.title }}</text>
        <text class="compose-preview__body">{{ draft.body }}</text>
        <view v-if="topicRows.length || confirmationImageCount" class="compose-preview__meta">
          <view class="compose-preview__topics">
            <view v-for="topic in topicRows" :key="topic.normalizedName">
              <text>#{{ topic.displayName }}</text>
              <text v-if="topic.issue" class="compose-topics__issue" role="alert">{{ topic.issue }}</text>
            </view>
          </view>
          <text v-if="confirmationImageCount" class="compose-preview__count">{{ confirmationImageCount }} 张图片</text>
        </view>
      </view>
      <view v-if="selectedScore && (!retryingReview || recovering)" class="compose-score">
        <ScoreAttachmentCard :record="selectedScore" preview :unavailable="scoreUnavailable" />
      </view>
      <text v-if="!recovering && !retryingReview" class="compose-preview__visibility">{{ confirmationVisibility }}</text>
      <text v-if="error" class="compose-form__error" role="alert">{{ error }}</text>
    </ActionOverlay>
    <IdentityLogin :prompt="prompt" @login="login" @cancel="cancelLogin" />
  </view>
</template>

<style scoped>
@import '../../features/community/read.wxss';

.compose-form {
  padding-top: 12px;
  padding-bottom: 8px;
}

.compose-result {
  padding: 16px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 16px;
}

.compose-result .community-author-state[data-state='pending'] {
  color: var(--ps-color-warning);
  background: var(--ps-color-warning-soft);
}

.compose-result__title,
.compose-receipt__post-title,
.compose-result__hint {
  display: block;
  margin-top: 12px;
  overflow-wrap: anywhere;
}

.compose-receipt__post-title {
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
}

.compose-receipt__topics {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

.compose-receipt__actions {
  display: grid;
  gap: 12px;
}

.compose-receipt__topic {
  max-width: 100%;
  padding: 5px 10px;
  font-size: 13px;
  line-height: 21px;
  color: var(--ps-color-accent);
  overflow-wrap: anywhere;
  background: var(--ps-color-accent-soft);
  border-radius: 8px;
}

.compose-receipt__media {
  margin-top: 18px;
}

.compose-receipt__cover {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 16px;
  align-items: center;
}

.compose-receipt__cover-frame {
  width: 84px;
  height: 84px;
  overflow: hidden;
  background: var(--ps-color-panel);
  border-radius: 10px;
}

.compose-receipt__cover-image {
  display: block;
  width: 100%;
  height: 100%;
}

.compose-receipt__count,
.compose-receipt__visibility {
  display: block;
  overflow-wrap: anywhere;
}

.compose-receipt__count {
  font-size: 14px;
  font-weight: 700;
  line-height: 21px;
}

.compose-receipt__visibility {
  margin-top: 8px;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.compose-receipt__images {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 14px;
}

.compose-receipt__image {
  width: 100%;
  height: clamp(68px, 27vw, 100px);
  overflow: hidden;
  background: var(--ps-color-panel);
  border-radius: 10px;
}

.compose-result__title {
  font-size: 25px;
  font-weight: 700;
  line-height: 34px;
}

.compose-result__hint {
  font-size: 14px;
  line-height: 21px;
  color: var(--ps-color-muted);
}

.compose-form__label,
.compose-form__hint,
.compose-form__error,
.compose-preview__title,
.compose-preview__body {
  display: block;
}

.compose-form__label,
.compose-preview__title {
  font-size: 16px;
  font-weight: 700;
  line-height: 24px;
}

.compose-form__categories {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 10px;
  margin: 4px 0 10px;
}

.compose-form__category {
  box-sizing: border-box;
  width: fit-content;
  min-width: 102px;
  max-width: 100%;
  min-height: 44px;
  padding: 7px 15px;
  margin: 0;
  font-size: 14px;
  line-height: 28px;
  color: var(--ps-color-text);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 999px;
}

.compose-form__category--selected {
  font-weight: 700;
  color: var(--ps-color-accent);
  background: var(--ps-color-accent-soft);
  border-color: var(--ps-color-accent-soft);
}

.compose-form__category::after {
  border: 0;
}

.compose-form__input,
.compose-form__body {
  box-sizing: border-box;
  width: 100%;
  padding: 12px;
  margin: 4px 0;
  font-size: 14px;
  line-height: 22px;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-outline);
  border-radius: 10px;
}

.compose-form__input {
  height: 48px;
  padding-top: 0;
  padding-bottom: 0;
  margin-bottom: 12px;
}

.compose-form__body {
  height: 102px;
}

.compose-form__hint {
  margin-bottom: 20px;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.compose-form__limit {
  margin-bottom: 6px;
  text-align: right;
}

.compose-form__error {
  padding: 10px 12px;
  margin-top: 12px;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-alert);
  background: var(--ps-color-alert-soft);
  border-radius: 8px;
}

.compose-field-header,
.compose-topics__header,
.compose-topics__notice {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
}

.compose-field-header .compose-form__limit {
  margin-bottom: 0;
}

.compose-topics__list,
.compose-preview__topics {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.compose-topics__list {
  margin: 4px 0 0;
}

.compose-topics__item {
  max-width: 100%;
}

.compose-topics__chip,
.compose-topics__add {
  box-sizing: border-box;
  display: flex;
  gap: 6px;
  align-items: center;
  width: fit-content;
  max-width: 100%;
  min-height: 44px;
  padding: 8px 10px;
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--ps-color-accent);
  text-align: left;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.compose-topics__add--empty {
  justify-content: center;
  width: 100%;
  font-size: 14px;
  font-weight: 700;
}

.compose-topics__chip::after,
.compose-topics__add::after {
  border: 0;
}

.compose-topics__chip--primary {
  background: var(--ps-color-accent-soft);
  border-color: var(--ps-color-accent);
}

.compose-topics__chip--issue {
  border-color: var(--ps-color-alert);
}

.compose-topics__name {
  min-width: 0;
  overflow-wrap: anywhere;
}

.compose-topics__primary {
  flex: none;
  font-size: 11px;
  font-weight: 700;
}

.compose-topics__count,
.compose-topics__issue {
  display: block;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.compose-topics__issue {
  color: var(--ps-color-alert);
}

.compose-topics__manage {
  width: 100%;
}

.compose-topics__retry {
  margin: 0;
}

.compose-preview {
  padding: 12px;
  color: var(--ps-color-text);
  background: var(--ps-color-canvas);
  border: 1px solid var(--ps-color-line);
  border-radius: 12px;
}

.compose-preview__category {
  display: block;
  margin-bottom: 6px;
  font-size: 12px;
  font-weight: 700;
  line-height: 20px;
  color: var(--ps-color-accent);
}

.compose-preview__title,
.compose-preview__body {
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.compose-preview__meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  align-items: baseline;
  margin-top: 8px;
  font-size: 12px;
  line-height: 20px;
}

.compose-preview__topics {
  flex: 1 1 auto;
  min-width: 0;
  color: var(--ps-color-accent);
  overflow-wrap: anywhere;
}

.compose-preview__count,
.compose-preview__visibility {
  color: var(--ps-color-muted);
}

.compose-preview__count {
  margin-left: auto;
}

.compose-preview__visibility {
  display: block;
  margin-top: 6px;
  font-size: 12px;
  line-height: 20px;
}

.compose-preview__body {
  margin-top: 8px;
  font-size: 14px;
  line-height: 22px;
}

.compose-action {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 49px;
}

.compose-score {
  display: grid;
  gap: 8px;
  margin-top: 12px;
}

.compose-score__entry {
  box-sizing: border-box;
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 44px;
  padding: 8px 12px;
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  color: var(--ps-color-text);
  text-align: left;
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.compose-score__entry::after {
  border: 0;
}

.compose-score__entry-hint {
  font-size: 13px;
  color: var(--ps-color-muted);
}

.compose-score__remove {
  width: 100%;
  margin-top: 8px;
  color: var(--ps-color-alert);
}

.compose-image-sources,
.compose-upload-actions {
  display: grid;
  gap: 8px;
}

.compose-images-retained {
  display: block;
  font-size: 12px;
  line-height: 20px;
  color: var(--ps-color-muted);
}

.compose-upload-actions__stop {
  margin: 0 auto;
}

.compose-outline-action {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  min-height: 46px;
  padding: 10px 12px;
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  line-height: 24px;
  color: var(--ps-color-accent);
  background: var(--ps-color-surface);
  border: 1px solid var(--ps-color-line);
  border-radius: 10px;
}

.compose-outline-action::after {
  border: 0;
}

.compose-outline-action.compose-topics__remove {
  margin-top: 8px;
  color: var(--ps-color-alert);
}

.compose-mine {
  padding-right: 8px;
  padding-left: 8px;
  margin: 0;
}

button.compose-action[disabled] {
  color: var(--ps-color-muted);
  background: var(--ps-color-neutral);
}
</style>
