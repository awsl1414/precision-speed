# README 与排障文档对齐报告

基线 `dev@1308caf`。只改确有错误或滞后处：`README.md`、`docs/troubleshooting.md`、`.rulesync/rules/overview.md`（改后跑 `pnpm rulesync` 重新生成 `AGENTS.md`）。未改 `src/`、`tests/`、`openspec/`。

## 一、README 坏链接

逐条 `ls` 核实后再改，全部指向归档目录：

| 原链接                                                                                       | 核实 | 修正                                                                                    |
| -------------------------------------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------- |
| `openspec/changes/add-mini-program-experience/design.md`                                     | MISS | `openspec/changes/archive/2026-12-07-add-mini-program-experience/design.md`             |
| `openspec/changes/add-mini-program-experience/cloud-delivery.md`                             | MISS | `openspec/changes/archive/2026-12-07-add-mini-program-experience/cloud-delivery.md`     |
| `openspec/changes/add-network-speed-test/design.md`                                          | MISS | `openspec/changes/archive/2026-12-07-add-network-speed-test/design.md`                  |
| `openspec/changes/add-network-speed-test/research.md`                                        | MISS | `openspec/changes/archive/2026-12-07-add-network-speed-test/research.md`                |
| `openspec/changes/add-network-speed-test/`（目录链接，任务清单的自检脚本只查 `.md`，会漏掉） | MISS | `openspec/specs/network-speed-test/spec.md`（变更已归档，现行口径在 `openspec/specs/`） |

`find openspec/changes/archive -name {design,cloud-delivery,research}.md` 的输出确认上述四个归档路径均真实存在，没有用到兜底查找。

代码目录段的正文补了一句「两者均已归档，现行行为以 `openspec/specs/` 为准」，避免读者把归档设计文档当成现行依据。

## 二、README 命令表对照 `package.json`

逐条对照 `scripts`：README 已有的 `build`、`typecheck`、`lint`、`test`、`dev:web` / `build:web` 都与脚本一致，无失效命令。`pnpm dev`、`pnpm open`、`pnpm dev:open` 已在「本地开发」正文；`pnpm spec` / `pnpm spec:list` / `pnpm rulesync*` 已在「项目规则与规格」正文；`pnpm figma:*` 已有专节。

唯一在 README 全篇无处可查的是 `stylelint` 脚本，补一行：`pnpm stylelint`（检查样式文件，加 `:fix` 自动修复）。README 的表格是紧凑风格，新增行沿用同一风格，未把整张表改成对齐填充。

## 三、README 内容陈述

- 开头「首版规划包括测速、历史记录、当前网络信息、公开排行和社区讨论」改为现状陈述。依据不是清单，而是 `src/features/`（含 `community-media`、`community-hashtags`、`advertising` 等 14 个模块）与 `openspec/specs/` 的 19 份规格：这些规格所在的变更都已归档，按项目约定归档即已交付。补上了实际存在的配图与内容广告，措辞限定在「已接入开发版」，不宣称已发布。
- 「代码目录」表逐条对照 `src/`：`src/history/pages/`、`src/community/pages/`、`src/moderation/pages/` 均在，分包根与 `weapp-subpackages.ts` 的 `community` / `history` / `moderation` 一致；`src/features/` 与 `src/platform/`（`hub`、`speed-test`、`wechat`）职责描述与目录实际内容相符。**该表未改动。**
- 「社区开关」「项目调试工具」「本机 Figma MCP」「技术文档」等段落核对后未发现滞后，保留原样。仅在调试工具段把 `[history]` 后补上同样存在的 `[media]`。

## 四、`docs/troubleshooting.md`

核对结论：原有的 `[network]` / `[history]` 前缀、`VITE_PRECISION_SPEED_NETWORK_DIAGNOSTICS` 与 `VITE_PRECISION_SPEED_PUBLICATION_DIAGNOSTICS`、`ReportingFailureKind` 七个分类、`lastReportingFailure()`、`hub-timeout.ts` 的 31000ms、`wifi-permission.ts`、`host-call.ts`、`hub-r7-contract.ts` 等引用全部与源码一致，**这些段落未改**。实际改动四处：

1. **漏了第三个诊断开关。** `src/features/community-media/media-diagnostics.ts` 真实存在，且 `src/platform/wechat/community-media.ts` 在预留、直传、取消与回包解析处都调用了它，但排障指南与 README 都没有 `VITE_PRECISION_SPEED_MEDIA_DIAGNOSTICS`。补入诊断开关表（默认关、只认 `1`、输出 `[media] <阶段> status=…`）。
2. **开关覆盖语义写错。** 原文「显式写 `=1` 打开、`=0` 关闭，两种取值都覆盖默认值」对网络开关成立（`=== '1' || (!== '0' && DEV)`），对另外两个只认 `=== '1'` 的开关不成立。改为分别陈述，并把「两个分支在正式构建里必须算成字面 `false`」限定到网络与历史两个开关。
3. **新增「社区配图」一节。** 按 `community-media-cause.ts` 的 `MediaUploadCause` 映射表写「页面提示 → 分类 → 平台原因 → 下一步」，并说明 `upload` 阶段只有状态码（`wx.uploadFile` 回执无正文，只认 `204`）、`shape` 行只记键名、诊断不写请求体（`uploadGrant` 是出站凭据）、图行「未通过」是完成阶段拒绝而非可重试失败。表中页面提示逐字取自 `ComposeImages.vue` 的 `FAILURE_NOTES`。
4. **修一个坏链接。** 「社区读取」末段的 `../../openspec/changes/tolerate-hub-optional-fields/proposal.md` 从 `docs/` 出发会越过仓库根，改为 `../openspec/...`。

## 五、AGENTS.md 与规则源

`AGENTS.md` 头部注明「由 RuleSync 从 `.rulesync/rules/overview.md` 生成」，`pnpm rulesync:check` 在改动前即报「All files are up to date」，因此不手改生成物。

规则源里「诊断输出由构建期开关控制」一条与现状不符：只列了两个开关（漏 `MEDIA`），且「只认精确值 `1`」对默认跟随开发构建、写 `=0` 可关闭的网络开关不成立。改 `.rulesync/rules/overview.md` 后运行 `pnpm rulesync`，`git diff AGENTS.md` 只有这一行变化，其余生成内容未受影响。改后 `pnpm rulesync:check` 仍为「All files are up to date」。

## 六、链接自检输出

README（任务给出的脚本，`MISS` 必须为 0）：

```text
OK docs/product/precision-speed.md
OK docs/troubleshooting.md
OK openspec/changes/archive/2026-12-07-add-mini-program-experience/cloud-delivery.md
OK openspec/changes/archive/2026-12-07-add-mini-program-experience/design.md
OK openspec/changes/archive/2026-12-07-add-network-speed-test/design.md
OK openspec/changes/archive/2026-12-07-add-network-speed-test/research.md
OK openspec/specs/network-speed-test/spec.md
OK .rulesync/rules/overview.md
OK src/platform/speed-test/README.md
```

0 个 MISS。另跑了一次覆盖全部相对链接（含目录、`.jsonc`、`.worktreeinclude`）的检查，README 13 条、`docs/troubleshooting.md` 2 条全部 OK，同样 0 MISS。

## 七、验证结果

| 命令                     | 结果                                                                                                                                                                       |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run typecheck`      | 通过，无输出                                                                                                                                                               |
| `npm run lint`           | 0 error、10 warning（全部是 `ts/no-use-before-define` 既有告警，与文档无关）                                                                                               |
| `node --test tests/`     | 788 tests、736 pass、3 fail、49 skipped；3 个失败全在 `tests/history-hub-results/rendered-history.test.ts`，即任务声明的基线时间炸弹，文档改动未引入新失败，也未触碰该文件 |
| `npm run spec`           | 19 passed, 0 failed                                                                                                                                                        |
| `npm run rulesync:check` | All files are up to date                                                                                                                                                   |

首次整跑时还出现过第 4 个失败 `tests/figma-mcp/lifecycle.test.mjs`「上游 IPC missing 时不宣告运行」：该用例随机取端口，当时 43693 被占用，报「端口仍被占用」。单独重跑该文件 12/12 通过，第二次整跑也只剩基线 3 个失败，属环境瞬时占用，与本改动无关。

## 八、发现但未改（超出本次边界）

- `docs/product/precision-speed.md` 仍在链接 `openspec/changes/adapt-community-to-miniapp-hub/contract-fixtures.md`、`openspec/changes/add-community-post-images/tasks.md`、`openspec/changes/add-community-hashtags/tasks.md`、`openspec/changes/add-content-ad-placements/tasks.md`，这些变更均已归档，链接同样失效；正文还写着「配图、话题……尚未合入或接入页面」，而 `src/community/pages/topic.vue` 与 `src/features/community-media/` 已在用。该文件不在本次允许改动范围内，建议单独安排一次产品文档对账。
- `docs/troubleshooting.md` 的「历史页与 Hub」表里「看 `[network]` 无关」一句读不通，可能是漏字。属既有文本，含义不明，未凭猜改写。
