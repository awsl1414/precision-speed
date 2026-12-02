# Proposal

## Why

Hub 仓已合入 `9023d3c`，把 precision-speed 全部 HTTP 接口定稿为唯一契约
`openspec/changes/finalize-precision-speed-api/contract.md`（索引见
`docs/miniapps/precision-speed/api-contract.md`）。用户要求「根据优化后的定稿 api：前端直接进行盲接」：
前端照契约写调用，不回问后端字段，不读 Hub 源码猜行为。本变更记录这次盲接的接线范围、已生效裁定，
以及契约没写清、需要回填 Hub 的缺口。

契约是目标态；后端尚有三处能力未交付（游客凭证路由 404、认领 501、发帖附件 `scoreReport` 未交付）。
前端按「能力探测」处理，不写平台分支或开关：`404` = 端点不存在、`501` = 能力未交付，两者都走同一套
「隐藏入口」判定，后端落地后自动可用。

## What Changes

- 新增前端唯一契约落点 `src/platform/hub/contract.ts`：错误 `code` 闭集与状态码映射、`details.kind` 闭集、
  逐码用户文案与恢复动作、`Idempotency-Key` 规范小写 UUID v4 校验、版本头常量、`SaveIntent`、
  能力探测（404/501）与 `bps → Mbps` 换算。
- 成绩域字段改名：`revision` → `resultRevision`；删除头 `X-Expected-Revision` → `X-Expected-Result-Revision`；
  删除已作废的回执动作 `reporting`（按 `422` 拒绝，不保留分支）。
- 删除客户端动作时间头 `X-Mutation-Started-At-Ms`：社区、举报、配图三处出站都不再发送；
  动作窗口由服务端时钟与 `receipt_ttl_ms` 决定。
- `Idempotency-Key` 收紧为规范小写 UUID v4：成绩出口在出站前拦截；社区动作键由 `createActionKey`
  统一铸成 `formatUuidV4`，端口只保留可打印 ASCII 形状白名单。
- 保存成绩支持 `intent`：`PUT /me/results/{resultId}` 正文为 `{ summary, intent }`，测速结束的自动上报用
  `auto`，历史里手动选择上传用 `explicit`；保存以路径上的 `resultId` 作幂等键，不携带 `Idempotency-Key`。
  认领预览是安全动作，携带 `Idempotency-Key` 按 `422` 拒绝。
- 新增成绩保存调用 `save`（解析 `applied` / `disabled`，`result` 为 `null` 不当失败）与游客凭证调用
  `issueGuestCredential`（404/501 降级、429 带 `Retry-After`、503 依赖不可用）。
- 新增发帖附件 `scoreReport` 形状与能力探测：`501` 或旧 `422 + issues[field=scoreReport, reason=unsupported]`
  都隐藏入口；当前先不提交该字段。
- 新增选择列表的提交窗过滤：只展示仍在 `retainedUntilMs` 内的记录（提交窗 = 保留期，不写死 30 天）。
- 候选 DTO 的字节上界从 8 GiB 提到契约合计上限 11,000,000,000 B，使契约默认预算（下载 10 GB + 上传 1 GB）
  不被整条拒绝；前端仍只执行候选下发的 `budget`，不写死预算值。

## Capabilities

### New Capabilities

- precision-speed-hub-api：前端按定稿契约调用 precision-speed HTTP 接口的接线、错误闭集与能力探测。

### Modified Capabilities

无。

## Impact

`src/platform/hub/{contract,results-port,community-port,guest-credential}.ts`、
`src/features/history/{hub-results-contract,hub-results-client,hub-results-runtime,publication,upload-selection}.ts`、
`src/features/result-reporting/{contracts,original-round}.ts`、`src/features/community/{hub-r7-client,score-report}.ts`、
`src/features/moderation/hub-client.ts`、`src/platform/wechat/community-media.ts`、
`src/platform/speed-test/candidate-dto-v1.ts`、`src/pages/history/index.vue` 及对应测试。

只读 Hub 仓，不修改它。不引入兼容代码（不保留旧字段、旧路径、旧错误码分支），不加平台分支，
不在代码里写死预算上限。契约缺口回填 Hub 的 `contract.md`，不在前端发明约定。
