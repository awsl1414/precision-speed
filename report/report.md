# W6b · 前端盲接 Hub 新 API 收尾报告

- worktree：`/home/logan/orca/workspaces/precision-speed/w6-frontend-blind`
- 分支：`awsl1414/w6-frontend-blind`，基线 `37aa063`
- 设计依据：`/home/logan/Desktop/workspaces/rust/miniapp-hub/docs/api/api-design.yaml`（只读）

## 结论先说

W6 的 38 个未提交改动**全部保留**，一处未回滚。W6 已经把源码里的候选、公网出口、平台鉴权路由、比较与游客凭证路径改到设计文件的新路径上，但它**没跑测试**：本工位接手的基线是 `pnpm test` 有 6 条失败、`pnpm lint` 有 10 个 error。这两项都已修好，现在三条验证全绿（`typecheck` / `lint` / `test` 均 exit 0）。

## 一、W6 已完成但未提交的 38 个文件（逐项确认保留）

全部保留，`git status` 仍显示为 `M`（改动是我的修修补补叠加在 W6 原文之上，没有回退任何一处）。

### 源码（21）

| 文件                                                 | W6 内容（已确认保留）                                                                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `src/platform/speed-test/candidate-source-v1.ts`     | 候选路径改 `/precision-speed/candidates`；查询键 `use_ip_hint`/`has_system_proxy` → `useIpHint`/`hasSystemProxy`             |
| `src/platform/speed-test/public-egress.ts`           | 出口路径改 `/precision-speed/public-egress`                                                                                  |
| `src/platform/hub/transport.ts`                      | 会话路由改 `/platform/auth/sessions`、`/platform/auth/me`、`/platform/auth/sessions/current`；登录 POST 带 `Idempotency-Key` |
| `src/platform/hub/index.ts`                          | 新增 `HubSessionKeys`，登录前异步取键，非规范键判 `unavailable`；补 `requiresRevision` 透传                                  |
| `src/platform/hub/results-port.ts`                   | `claim-previews` → `claim-preview`，认领预览改为必须带动作键的空正文 POST                                                    |
| `src/platform/hub/community-port.ts`                 | 社区前缀校验与动作键策略                                                                                                     |
| `src/platform/hub/guest-credential.ts`               | 游客凭证改 `/precision-speed/guest-credentials`                                                                              |
| `src/platform/wechat/hub-trusted.ts`                 | 动作键池改双通道（`createActionKey` 同步 / `acquireActionKey` 异步），装配处注入 `sessionKeys`                               |
| `src/platform/wechat/community-image-read.ts`        | 图票签发带动作键，池空时判不可用                                                                                             |
| `src/platform/wechat/community-media.ts`             | 媒体上传/读取路径与动作键                                                                                                    |
| `src/features/ranking/anonymous-board.ts`            | 拆出 `fixedProductScope` / `fixedLeaderboardEndpoint` / `fixedComparisonEndpoint`                                            |
| `src/features/ranking/anonymous-comparison.ts`       | 比较端点改 `/precision-speed/comparisons`，POST 带动作键                                                                     |
| `src/features/ranking/anonymous-ranking-page.ts`     | 比较端点改用 `fixedComparisonEndpoint`，透传 `createActionKey`                                                               |
| `src/features/history/hub-results-client.ts`         | 认领预览换路径并接收 `actionKey`                                                                                             |
| `src/features/history/hub-results-runtime.ts`        | 认领预览透传动作键                                                                                                           |
| `src/features/community/hub-r7-client.ts`            | 草稿提交路由 `/me/drafts/{draftId}/submission`；修订 `/posts/{id}/revisions`                                                 |
| `src/features/community/hub-r7-actions.ts`           | 修订路由 `/posts/${target}/revisions`                                                                                        |
| `src/features/community-media/hub-media-contract.ts` | 私传前缀 `/platform/files/`                                                                                                  |
| `src/features/community-media/hub-media.ts`          | 媒体契约随平台路由调整                                                                                                       |
| `src/features/community-media/platform.ts`           | 同上                                                                                                                         |
| `src/features/community-media/read-runtime.ts`       | 同上                                                                                                                         |

### 测试（17）

| 文件                                                  | W6 内容（已确认保留）                                          |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| `tests/hub-session/session.test.ts`                   | 会话路径 + `Idempotency-Key` 断言；`submissions` → `revisions` |
| `tests/hub-contract/capabilities.test.ts`             | 能力清单基线                                                   |
| `tests/hub-trusted/assembly.test.ts`                  | 装配断言（其中 1 条本工位重写，见第二节）                      |
| `tests/hub-trusted/results-port.test.ts`              | 认领预览路径与动作键断言（本工位补 fixture，见第二节）         |
| `tests/history-hub-results/client.test.ts`            | 认领预览路径断言                                               |
| `tests/history-hub-results/rendered-history.test.ts`  | 渲染路径断言                                                   |
| `tests/network-info/public-egress.test.ts`            | 出口 URL 改 `/precision-speed/public-egress`                   |
| `tests/speed-test-home/candidates-port.test.ts`       | 候选 URL 与 `useIpHint` 键                                     |
| `tests/speed-test-home/v1-home.test.ts`               | 候选 URL 与 `useIpHint` 键                                     |
| `tests/speed-test/candidate-core.test.ts`             | 候选路径与 `useIpHint` 键                                      |
| `tests/support/real-round.ts`                         | 真机轮次候选 URL                                               |
| `tests/result-reporting/reporting-port-guest.test.ts` | 游客出站路径                                                   |
| `tests/community-hub-r7/client.test.ts`               | R7 路径与动作键                                                |
| `tests/community-hub-r7/media-contract.test.ts`       | 媒体契约                                                       |
| `tests/community-hashtags/hub-topic-client.test.ts`   | 话题客户端                                                     |
| `tests/community-media-wechat/read.test.ts`           | 读路径                                                         |
| `tests/community-media-wechat/storage.test.ts`        | 存储目标                                                       |

## 二、本工位新增的改动

### 1. 修复 W6 遗留的 6 条失败测试（`pnpm test` 由 6 fail → 0 fail）

W6 把「创建会话必须带 `Idempotency-Key`」落进 `src/platform/hub/index.ts` 后，没同步测试夹具，导致登录在测试里根本不发请求。

- `tests/hub-trusted/results-port.test.ts`：fixture 补第 6 个参数 `{ create: async () => SESSION_ACTION_KEY }`。登录流程多了一步异步取键，登录请求比旧流程**晚一个微任务**到达宿主，原来数 2 个 `await Promise.resolve()` 不够。抽出 `startCode()` 辅助函数（3 个微任务 + 注释说明原因），`login()` 与「换号」用例都复用它，不再各写一份 tick 计数。
- `tests/hub-trusted/assembly.test.ts`：`历史写动作在安全随机不可用时显式不可用` 这条用例的前提被新契约改掉了——随机源始终失败时，连创建会话都拿不到键，登录本身不可用，原来的 `signIn(...)` 必然拿不到请求而崩溃。改为断言真正成立的事实：登录返回 `unavailable`、零请求、`hubHistoryResults.available()` 为 false、`createActionKey()` 仍为 `undefined`。用例名同步改为「安全随机不可用时登录与历史写动作都显式不可用，不伪造动作键」。

### 2. 补齐 W6 改了但没测的查询键

`tests/speed-test/candidate-core.test.ts` 新增 1 条用例（不依赖 fixture，默认运行）：断言候选路由为 `/api/v1/apps/ps-a/precision-speed/candidates`，且出站查询串只有 `useIpHint` 与 `hasSystemProxy` 两种组合；非布尔代理值直接判 `invalid` 且不发请求。W6 把两个键从 snake_case 改成 camelCase 时没有任何用例覆盖。

### 3. 删掉 W6 留下的重复导出名（兼容代码）

`src/features/ranking/anonymous-board.ts` 里 `fixedBoardEndpoint` 只是 `fixedLeaderboardEndpoint` 的别名，两条路径、两个名字指向同一个新端点。按「禁止兼容代码」的约束删掉别名，两处调用点（`anonymous-board.ts`、`anonymous-ranking-page.ts`）改用 `fixedLeaderboardEndpoint`。无文档引用该名字。

### 4. 文档与规格里的旧路径

| 文件                                                      | 改动                                                                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `src/platform/speed-test/README.md`                       | 第 7 行候选路径与 `useIpHint` 键；第 14 行出口路径；补充「只接受这两个键、各至多一次」的设计约束与旧键禁用的原因                      |
| `src/platform/hub/README.md`                              | 会话路由改 `/platform/auth/*`；补 `HubSessionKeys` 与「缺键零请求」；订正「应用与页面没有引用这里」这句——实际由 `hub-trusted.ts` 装配 |
| `src/features/history/README.md`                          | 认领预览 `claim-previews` → `claim-preview`，并注明空正文、必须带 `Idempotency-Key`                                                   |
| `openspec/specs/network-speed-test/spec.md`               | 候选端点与默认 `useIpHint=false`                                                                                                      |
| `openspec/specs/network-information/spec.md`              | 公网出口端点                                                                                                                          |
| `openspec/changes/tolerate-hub-optional-fields/design.md` | 仅表格空白对齐（见下条）                                                                                                              |

`openspec/changes/archive/**` 是历史记录，一律未动。

### 5. 修掉一个与本工位无关的既存 lint 失败

`pnpm lint` 接手时就有 **10 个 error**，全部在 `openspec/changes/tolerate-hub-optional-fields/design.md` 的一张 markdown 表格（`format/prettier` 要求对齐）。该文件在 `HEAD` 上就是未格式化的，与 W6 和本工位的改动都无关。因为验证步骤要求 `pnpm lint` 通过，用 `eslint --fix` 做了纯空白对齐（10 insertions / 10 deletions，语义零变化）。**这处改动落在另一个进行中的变更里，请协调者确认不与该变更的负责人冲突。**

### 6. 交付物

- 本报告 `report/report.md`
- 提交（见文末）

## 三、验证实际输出

三条命令都在 worktree 根目录执行，`timeout` 均未触发。

```sh
cd /home/logan/orca/workspaces/precision-speed/w6-frontend-blind
timeout 120 pnpm typecheck
```

```text
$ vue-tsc --noEmit -p .weapp-vite/tsconfig.app.json
exit=0
```

无任何诊断输出。

```sh
timeout 300 pnpm lint
```

```text
✖ 10 problems (0 errors, 10 warnings)
exit=0
```

10 个 warning 全部是既存的 `ts/no-use-before-define`（`src/features/network-info/index.ts`、`src/history/pages/detail.vue`、`src/platform/hub/index.ts`），0 error。接手时是 `10 problems (10 errors, 10 warnings)`。

```sh
timeout 300 pnpm test 2>&1 | tail -30
```

```text
ℹ tests 747
ℹ suites 0
ℹ pass 702
ℹ fail 0
ℹ cancelled 0
ℹ skipped 45
ℹ todo 0
ℹ duration_ms 31414.163254
exit=0
```

用例总数由接手时的 746 变为 747（新增第 2 节那条候选查询键用例）。

补充：

```sh
timeout 120 pnpm spec
```

```text
Totals: 19 passed, 0 failed (19 items)
```

任务给定的自查命令：

```sh
grep -rn "speed-tests/candidates\|network-info/public-egress\|/api/v1/apps/{app}/sessions\|/me/profile-data" src/ tests/ \
  | grep -v "precision-speed/candidates\|precision-speed/public-egress"
```

无命中（`grep` exit 1）。全仓扫（含 `docs/`、`openspec/specs/`，排除 `archive/` 与 `node_modules`）只剩 `src/platform/speed-test/README.md:7` 一处命中，那是本次特意写入的「不要再传 `use_ip_hint`、`has_system_proxy` 之类旧键」警示句。

## 四、调用点排查结果

按设计文件的路由清单逐条核对，`src/` 构造的每条 Hub 路径都能对上：

- 候选 `/precision-speed/candidates`、出口 `/precision-speed/public-egress`、比较 `/precision-speed/comparisons`、游客凭证 `/precision-speed/guest-credentials`、榜单 `/precision-speed/leaderboard`、本人成绩 `/precision-speed/me/results[...]`、社区 `/precision-speed/community/[...]`、平台 `/platform/auth/*`、`/platform/files/*`。
- 社区另两个子资源与设计一致：草稿提交 `/community/me/drafts/{draftId}/submission`（`hub-r7-client.ts:261`）、修订 `/community/posts/{postId}/revisions`（`hub-r7-actions.ts:124`）。
- 回执动作枚举 `save|delete|publish|unpublish|claim` 与设计一致。
- 认领预览 `POST .../claim-preview` 空正文 + `Idempotency-Key` + 201，与设计一致。

没有发现任何第二条路径、fallback 或双写。

## 五、设计文件中发现的歧义与残留缺口

### 1. 认领预览缺少设计要求的 `X-Precision-Guest-Token`（既存缺口，未修）

设计文件 `claim-preview` 把 `X-Precision-Guest-Token` 列为 **required** 头（原文「原游客凭证，用于认领」）。前端全仓没有一处发送该头（`git grep` 在 `HEAD` 上同样为 0），实现只用 `scope.claim === true` 这个布尔门控。也就是说，`OwnResultsScope` 根本不携带原游客令牌，真机认领会因缺头被 Hub 拒。

这是 W6 之前就存在的缺口（W6 只改了路径与签名），修它需要把游客令牌接进成绩作用域并新增凭证流转，属于行为变更、需要独立的 OpenSpec 变更，超出本次「路径盲接」范围。**建议单开一个变更处理，不要顺手补。**

### 2. `GET /platform/capabilities` 与 `/platform/profile` 等平台路由没有被前端调用

设计文件有 `/platform/capabilities`、`/platform/profile`、`/platform/privacy/*`、`/platform/phone/*`、`/platform/avatar/*`，前端只接了 `/platform/auth/*` 与 `/platform/files/*`。不属于本次「旧路径迁移」范畴（前端从未接过它们），记录在此避免误以为漏改。

### 3. 查询键命名在历史文档里是 snake_case，设计文件是 camelCase

`openspec/changes/archive/2026-12-07-add-network-speed-test/*` 与 `openspec/specs/network-speed-test` 原文写的是 `use_ip_hint` / `has_system_proxy`，设计文件是 `useIpHint` / `hasSystemProxy`。已按设计文件与 `archive` 保守处理：主规格改成 camelCase，`archive` 保留历史原样。若后续有人只读 `archive` 会得到相反结论。

### 4. `public-egress` 有 405 分支，客户端没有对应处理

设计文件为 `public-egress` 定义了 `405 method_not_allowed`（仅 GET/HEAD），但客户端只会发 GET，因此没有处理分支。不是缺陷，仅记录该状态不可达。

### 5. 设计文件把同一 tag `precision-speed-candidates` 同时挂在 `candidates`、`public-egress` 和社区图片路由上

命名上 `public-egress` 与「候选」共用一个 tag，容易误以为出口自查属于候选目录。前端实现（`public-egress.ts` 不经过候选目录、无授权）按正文描述走，不按 tag 归类。属于设计文件的命名歧义。

### 6. 仍存在一处指向已删文件的文档（未改，需归属决定）

`docs/product/b6-wechat-host-evidence.md:17` 的宿主证据表写着 `hub-session.ts:161–215,218–245` 与 `POST /sessions`。`src/platform/hub/hub-session.ts` 已经不存在（现为 `src/platform/hub/index.ts`），路由也已改为 `/platform/auth/sessions`。

**没有改**：这是一张标注了验证日期的宿主证据记录（「登录指南编辑于 2026-06-16」），改掉行号与路由会让它看上去像在某个日期验证过一条当时并不存在的路径。需要该文档的负责人决定是补一条「记录时点说明」还是整行重写。

## 六、提交

分支 `awsl1414/w6-frontend-blind`，见 `git log -1`。
