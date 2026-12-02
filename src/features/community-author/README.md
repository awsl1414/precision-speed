# 社区作者端接入

社区首页可在 `communitySources.identity`（`sources.ts`）的会话校验成功后显示「我的发帖」，通过 `openPage({ path: 'pages/community/mine' })` 打开列表。`pages/community/mine?postId=…` 打开作者详情，页面重新校验会话并读取 `community.myPost`。发布页标题栏已有登录后可用的列表入口。

## 提交与查证

文字、话题、配图和测速附件放在同一个 `AuthorDraft` 中，上传与提交使用同一个 `draftId`。图片在游客阶段只供本机草稿预览。用户确认、通过登录校验且会话有效后，`createAuthorDraftSubmission` 才调用媒体草稿的 `confirmUpload`；全部配图就绪才用返回的 `imageIds` 组装提交命令。失败保留草稿及有效上传，不能自动去掉配图发布。登录回跳只恢复确认，不自动上传或写入。

提交时保留原负载、请求号和开始时间。结果不明先用 `community.draftStatus` 查证，必要时再用 `community.myPost` 核对版本和内容。只有确认仍可重试时，才在用户再次确认后复用原命令；不能因响应丢失就换键重发。

## 恢复审核失败的帖子

- `community.myPost` 返回当前会话下可读的作者详情，包括正文、话题、有序图片 ID 和已有测速附件等。审核未通过或暂不可用时，可根据带 `revisionDraft.draftId` 的响应恢复，无需依赖本机草稿；恢复带图的未通过版本还需要媒体草稿工厂。旧响应没有该字段时，仅使用当前运行中匹配的本机草稿，并用 `community.draftStatus` 复核帖子、版本和状态。
- `restoreAuthorRevision` 沿用原 `draftId`、`postId` 和当前 `revision`，恢复分类、标题、正文、话题、配图顺序和已确认附件。问题图可移除或替换，其余图保留绑定；审核暂不可用时原样重试，无需重新上传已绑定图片。修订或重试提交包含 `expectedRevision`。
- 私有读取前后均校验当前会话。恢复时再次核对帖子版本和审核状态，下架、删除、版本变化或换号时不得继续沿用旧快照或读图权限。读图按当前会话和版本重新取得作者范围的授权；昵称不能替代会话授权。

行为见[帖子配图规格](../../../openspec/changes/add-community-post-images/specs/community-post-images/spec.md#requirement-带图帖子审核与作者反馈)，目标微信环境验收见[配图任务](../../../openspec/changes/add-community-post-images/tasks.md#2-审核和浏览)。

## Hub R7 模式（T7）

`communitySources`（`sources.ts`）在 `VITE_PRECISION_SPEED_HUB_TRUSTED` 经 `platform/wechat/hub-trusted.ts` 装配成功时改用 Hub R7 读取、写入与作者投影，否则原样回退 `cloudRuntime`；不存在“请求失败再换后端”的分支，页面只看 `communitySources.hub`，不自行推断后端。Hub 模式的身份来自 B6 会话与 `community/me/context`：昵称如实投影，维护能力当前恒为 `false`，页面不得自行推断。

R7 首发只覆盖文字与作者 12 个 method/path，页面入口是 `pages/community/{index,detail,compose,mine}.vue`。其余能力的当前归属：

- 举报与维护走独立的 Hub 端口 `features/moderation/sources.ts`（`hubModerationRuntime`），与社区读写共用同一身份实例。
- 话题读取由 `features/community-hashtags/public-runtime.ts` 的 `bindCommunityTopics` 绑定，只由受信组合层调用；草稿里的话题按同一形状投给当前后端。
- 媒体（图片上传与读图）和测速附件仍未迁 Hub，相关组件仍直接使用 `cloudRuntime`。Hub 未交付这些能力时，带图或带附件的提交会被 Hub 以未实现拒绝；附件在提交前即由装配层给出说明（`communitySources.scoreAttachmentNotice`），不剥离用户已选的图片或附件后再发。
