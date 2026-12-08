# 社区话题草稿接口

[话题行为规格](../../../openspec/changes/add-community-hashtags/specs/community-hashtags/spec.md)

- 从 `[]` 开始，把 `addDraftTopic`、`removeDraftTopic`、`setPrimaryDraftTopic` 返回的有序数组保存在帖子草稿中。预填和选择器传入 [Hub 接线](./hub-topic-integration.md)核验过的选项。Hub 来源随本机草稿选项保留，只用于区分部署与去重；`toTopicSubmissions` 对任何来源都按同一形状生成投稿项（已登记用 `topicId`，新候选用 `name`），不因来源拒绝发布。
- `validateTopicName` 返回展示名称 `displayName` 和比较键 `normalizedName`。服务端接入时应导入同一个共享模块。固定的 Unicode 18.0 数据负责 NFC、字素边界、名称字符类别和拉丁大小写折叠。
- `detectBodyTopicTrigger` 接收上一份已提交正文、本次正文和光标。选区替换还需传入原选区。光标和选区使用 UTF-16 偏移。输入法合成期间传 `composing`，阶段无法确认时传 `unknown` 并保留「关联话题」入口。
- 正文内继续输入搜索词时，将该次已提交输入交给 `trackBodyTopicQuery`。独立搜索框只更新选择器查询。添加结果为 `selected` 或 `duplicate` 时，将最新正文和输入阶段传给 `finishBodyTopicTrigger(..., 'select')`，取消时传 `'cancel'`。关闭选择器后丢弃触发记录。
- 微信页面接入时，将返回的正文和光标设置到 `textarea`，再恢复焦点。微信文档从基础库 3.2.0 起列出输入法合成事件，是否触发还取决于输入法支持。需在目标宿主核对事件时序、偏移单位和焦点恢复。 [微信 textarea 文档](https://developers.weixin.qq.com/miniprogram/dev/component/textarea.html)
