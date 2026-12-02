# Tasks

## 1. 契约落点与错误闭集

- [x] 1.1 新增 `src/platform/hub/contract.ts`：13 个 `code` 闭集、`409/422/503` 的 `kind` 闭集、逐码文案与恢复动作、`Retry-After` 解析。
- [x] 1.2 实现 `readContractError`：`409` 必须有 `kind`；`422` 有 `kind` 须在闭集内、无 `kind` 必有非空 `issues[]`；`503` 的 `kind` 越界即拒绝。
- [x] 1.3 实现能力探测 `probeCapability`（404 → absent、501 → not-implemented）与 `bpsToMbps`。
- [x] 1.4 补 `tests/hub-contract/contract.test.ts` 覆盖闭集、`kind` 规则、文案、幂等键与换算。

## 2. 成绩域改名与保存

- [x] 2.1 `revision` → `resultRevision`：DTO、客户端、运行时、发布流、历史页与结果上报回执全部改名。
- [x] 2.2 删除头 `X-Expected-Revision` → `X-Expected-Result-Revision`；`results-port` 只认新头。
- [x] 2.3 删除回执动作 `reporting`：`OwnReceiptAction` 与 `isReceiptAction` 只保留 `save|delete|claim|publish|unpublish`。
- [x] 2.4 `results-port` 新增保存路由：正文 `{ summary, intent }`，不携带 `Idempotency-Key`；认领预览按安全动作拒绝动作键。
- [x] 2.5 `hub-results-client` 新增 `save`，解析 `applied`/`disabled`；`result: null` 不当失败。
- [x] 2.6 `result-reporting` 的 `SaveBody` 增加 `intent`，测速结束固定 `auto`；`isSaveBody` 只放行 `summary` 与 `intent`。
- [x] 2.7 补保存用例：正文形状、幂等键、`disabled`、非法 `intent` 零流量。

## 3. 动作头删除与幂等键收紧

- [x] 3.1 删除社区、举报、配图三处 `X-Mutation-Started-At-Ms` 出站与 `community-port` 的校验/转发。
- [x] 3.2 成绩出口 `Idempotency-Key` 收紧为规范小写 UUID v4；社区动作键由 `createActionKey` 铸成 UUID v4，端口保留可打印 ASCII 白名单。
- [x] 3.3 更新受影响用例：删除动作头断言、改版本头名、认领预览改为不带动作键。

## 4. 未交付能力的探测与降级

- [x] 4.1 新增 `src/platform/hub/guest-credential.ts`：匿名 `POST /results/guest-credentials`，404/501 降级为「游客仅本机保存」且不重试，429 带 `Retry-After`。
- [x] 4.2 新增 `src/features/community/score-report.ts`：`scoreReport` 形状、`501` 与旧 `422 + issues` 的能力探测；当前不提交该字段。
- [x] 4.3 认领入口继续以双证作用域 `scope.claim` 为前提；`501` 时隐藏入口。
- [x] 4.4 补 `tests/hub-contract/capabilities.test.ts` 覆盖三处未交付能力与提交窗过滤。

## 5. 预算与选择窗

- [x] 5.1 候选 DTO 字节上界提到契约合计上限 11,000,000,000 B，接受契约默认预算；仍只执行下发 `budget`。
- [x] 5.2 新增 `src/features/history/upload-selection.ts`：按 `retainedUntilMs` 过滤，不展示超出提交窗的记录。
- [x] 5.3 更新候选预算用例到契约默认值（10 秒 / 10 GB / 1 GB）。

## 6. 验收与文档

- [x] 6.1 `pnpm typecheck`、`pnpm build`、`node --test tests/` 通过；失败集合与基线逐字相同（680 → 702 tests，14 fail 不变）。
- [x] 6.2 `pnpm spec` strict 校验通过。
- [ ] 6.3 契约缺口回填 Hub `contract.md`（见回执「契约缺口清单」），Hub 仓只读，由 Hub 侧提交。
- [ ] 6.4 后端三处能力落地后，用原复现路径复验游客凭证、认领与 `scoreReport`。
