# 统一网络请求超时为 30 秒默认，特殊需求单独覆盖

基线 `dev@7cace29`，工作树 `new-child` / `unify-timeouts`（分支 `awsl1414/unify-timeouts`）。

## 结论

选了 **A**：客户端默认预算仍是 `31_000`，但现在是**唯一常量**，四处重复已删。
`31_000 = Hub 30000 + 1s 余量`，关系写在常量注释里，不再靠四段注释互相提醒。

- 默认网络请求超时只有一个来源：`src/platform/wechat/hub-timeout.ts` 的 `HUB_REQUEST_TIMEOUT_MS`。
- 唯一覆盖：图片上传用 `HUB_UPLOAD_TIMEOUT_MS = 61_000`，理由写在常量和调用点两处（见下）。
- 测速窗口参数一个没动。

## 完整超时点清单

### 网络请求超时（本次收敛）

| 文件:行                                                     | 改前                          | 改后                                        | 用途                               |
| ----------------------------------------------------------- | ----------------------------- | ------------------------------------------- | ---------------------------------- |
| `src/platform/wechat/hub-timeout.ts:16`                     | —                             | `HUB_REQUEST_TIMEOUT_MS = 31_000`           | **唯一来源**：所有 Hub 请求默认值  |
| `src/platform/wechat/hub-exchange.ts:68`                    | `DEFAULT_TIMEOUT_MS = 31_000` | `input.timeoutMs ?? HUB_REQUEST_TIMEOUT_MS` | 原生传输兜底默认                   |
| `src/platform/wechat/hub-trusted.ts:190`                    | `REQUEST_TIMEOUT_MS = 31_000` | `HUB_REQUEST_TIMEOUT_MS`                    | 会话 / 本人成绩请求                |
| `src/platform/wechat/hub-trusted.ts:568`、`590`             | 同上                          | `HUB_REQUEST_TIMEOUT_MS`                    | `wx.login` 取码及其看门狗          |
| `src/platform/wechat/hub-trusted.ts:739`                    | 同上                          | `HUB_REQUEST_TIMEOUT_MS`                    | 话题（话题预填）匿名请求           |
| `src/features/ranking/anonymous-board.ts:188`、`191`、`295` | `REQUEST_TIMEOUT_MS = 31000`  | `HUB_REQUEST_TIMEOUT_MS`                    | 匿名榜单请求、本地截止、取消计时器 |
| `src/features/ranking/anonymous-comparison.ts:244`          | `TIMEOUT_MS = 31000`          | `HUB_REQUEST_TIMEOUT_MS`                    | 匿名对比截止                       |
| `src/platform/wechat/community-media.ts:312`                | **无 `timeout` 字段**         | `HUB_UPLOAD_TIMEOUT_MS = 61_000`            | 精确上传传图（唯一覆盖）           |

### 明确保留独立：不是网络请求超时

| 文件:行                                                           | 值                                                                                                                                                                                                                                                                                        | 性质                                                     |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `hub-trusted.ts:220`（`createPublicEgressTransport`）             | `input.deadlineMs - Date.now()`                                                                                                                                                                                                                                                           | 公网出口自查，预算来自测量窗口 `PUBLIC_EGRESS_LIMIT_MS`  |
| `platform/wechat/candidates.ts:80`                                | `timeout: deadlineMs`                                                                                                                                                                                                                                                                     | 候选请求，预算由本轮 `CANDIDATE_REQUEST_LIMIT_MS` 派生   |
| `platform/wechat/measurement-adapter.ts:284`、`479`、`584`、`787` | `Math.max(1, deadlineMs - now)`                                                                                                                                                                                                                                                           | 测速测量传输（工位 `fix-node-download` 在改，本次未动）  |
| `features/speed-test/**`                                          | `PING_LIMIT_MS 2_500`、`SELECTION_WINDOW_MS 1_200`、`SELECTION_WINDOW_WEAK_MS 2_000`、`CANDIDATE_REQUEST_LIMIT_MS 2_000`、`STABILIZE_MAX_MS 1_500`、`ROUND_MARGIN_MS 6_000`、`ROUND_LIMIT_MS 30_000`、`CONNECTION_LIMIT_MS 1_000`、`PROBE_LIMIT_MS 3_000`、`FORMAL_SAMPLE_LIMIT_MS 8_000` | 测量语义，改成 30 秒会让一轮测速变成两分钟以上且读数失真 |
| `platform/speed-test/public-egress.ts:10`                         | `PUBLIC_EGRESS_LIMIT_MS = 1_200`                                                                                                                                                                                                                                                          | 自查窗口，同上                                           |
| `platform/speed-test/candidate-dto-v1.ts:12`                      | `CANDIDATE_BUDGET_MAX_MS = 60_000`                                                                                                                                                                                                                                                        | 宿主单请求能力上界，不是预算                             |
| `platform/wechat/reporting-port.ts:19`                            | `GUEST_RETRY_FALLBACK_MS = 60_000`                                                                                                                                                                                                                                                        | 429 无 `Retry-After` 时的本端退避，不是请求超时          |
| `features/community/index.ts:50`                                  | `latencyMs <= 30_000`                                                                                                                                                                                                                                                                     | 数据校验范围，不是超时                                   |

### 未修但必须知道的缺口

| 文件:行                                                             | 现状                  | 说明                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/platform/wechat/community-image-read.ts:160`（`downloadFile`） | **无 `timeout` 字段** | 图片读取（`wx.downloadFile`）与上传同类，仍走宿主默认值。`DownloadFileOption.timeout` 从基础库 2.10.0 起支持（`miniprogram-api-typings` 第 4941 行），本项目 `libVersion 3.13.2`，加一行即可。该文件不在本工位可写路径内，且 `fix-image-post` 工位在做配图，故只报不改。 |

## 图片上传超时的查证结论

任务里写的「完全无界」不准确：它没有显式值，但受宿主默认值约束。四项证据：

1. **基础库能力**：`wx.uploadFile` 的 `timeout` 自基础库 2.10.0 起支持（`node_modules/miniprogram-api-typings/types/wx/lib.wx.api.d.ts:13887-13890`）。本项目 `project.config.json:45` 为 `libVersion 3.13.2`，可用。
2. **本仓没有任何 `networkTimeout` 覆盖**：全仓 `grep networkTimeout` 无命中（`app.json` 由 weapp-vite 生成，仓库里没有手写配置），因此走宿主默认值，即微信文档里 `networkTimeout.uploadFile` 的默认 `60000ms`。
3. **Hub 侧对上传单独放行 60 秒**：`miniapp-hub/src/middleware/private_file_limits.rs:19`、`47-49` 用 `is_upload` 把精确上传 POST 从全局 30 秒超时里摘出来，给 `Duration::from_secs(60)`；Hub `docs/wiki/timeouts.md:43` 也记着「60s（上传）/ 全局 `timeout`（其余）」。客户端拼出的上传地址正好命中该路由：客户端 `privateUploadsPrefix = '/private-file-uploads/'` + `appPath` 等于 Hub 的 `UPLOAD_PATH = "/api/v1/apps/{app}/private-file-uploads/{upload}"`。
4. **客户端没有额外的图片 deadline**：`lease.expiresAtMs`（Hub 签发的租约）只在调用时比较（`community-media.ts:195`、`279`），没有计时器；`features/community-media/**` 里也没有别的超时或过期调度。

**用户记得的「发图片请求时间要求极短」在当前代码里找不到**：`git log -S "timeout" -- src/platform/wechat/community-media.ts` 无提交，该文件从未设过短超时；仓库里也不存在针对图片的短 deadline。若确实存在过，它已在别处被移除或只在 Hub 侧（而 Hub 侧给的是 60 秒，比 30 秒更宽），本次不成立。

**因此补的是显式 `timeout: HUB_UPLOAD_TIMEOUT_MS = 61_000`**，而不是默认的 31 秒。理由：单图上限 20 MiB（`COMMUNITY_MAX_IMAGE_BYTES`），慢速移动网络下 20 MiB 本就要几十秒；把上传压到 31 秒会把「今天能传完、服务端也接受（60 秒）」的图片截在本地，用户只看到无业务信息的传输失败——这正是本次要避免的「卡自己人」。取 60 秒 + 1 秒余量，与默认值同一套「严格大于服务端」的取法。这是全仓唯一的按调用类型覆盖，理由写在常量注释和调用点两处。

## 为什么选 A 而不是 B

1. `openspec/specs/speed-test-ranking/spec.md:11` 已经把这个方向写成规格：「客户端截止时间 MUST 严格大于 Hub 的请求总预算（`REQUEST_TIMEOUT_MS`，默认 30000ms）……当前 31000ms」。选 B 要改的是这条已生效的规格。
2. Hub 的 30000 不只是「慢到掐断」的兜底：它同时是外部调用预算和 `408` 的产生机制（Hub `docs/wiki/timeouts.md`）。客户端先于它断开，就拿不到 `408 request_timeout` / `503 service_unavailable`，只能得到无诊断信息的传输超时。
3. B 要动 Hub 仓：把 `server.middlewares.timeout_request.timeout` 压到 30000 以下，会同时缩短微信换码、凭证刷新、文字审核、图片送审、手机号换取的预算（Hub 明说「全仓唯一的网络超时」），代价远大于收益。本工位不改 Hub 仓。

**顺带发现的跨仓文档冲突（未改，供协调者定）**：Hub `docs/wiki/timeouts.md:51-53` 的「客户端（小程序仓）」一节仍写「榜单与对比页的 8000 毫秒会先于 Hub 的上限触发，这是有意的取法」，并以「客户端预算 = 用户愿意等多久，与 Hub 预算互不依赖」立论。但客户端在本仓 `1f44c98`（2026-12-04 02:56）已把这两处从 8000 提到 31000，Hub 那段的数字和立论都与客户端现状不符。这属于 Hub 仓文档，本次只记录。若最终采纳「客户端预算与 Hub 天花板解耦」的立论，那正好是 B 的变体，需要连同规格一起改。

## 验证

```
pnpm lint      → 0 errors（10 条既有 warning，均为 ts/no-use-before-define，与本次改动无关）
pnpm typecheck → 通过（vue-tsc，exit 0）
node --test tests/ → tests 561 / pass 516 / fail 0 / skipped 45
```

定向复核：`node --test tests/hub-trusted/ tests/community-media-wechat/ tests/ranking-client/` → 76 项，fail 0。

新增两条断言把数值钉住：

- `tests/hub-trusted/exchange.test.ts`：不传 `timeoutMs` 时实际发给宿主的 `timeout` 必须是 `31_000`（默认值只有一处来源）。
- `tests/community-media-wechat/storage.test.ts`：`uploadFile` 收到的 `timeout` 必须是 `61_000`。

`grep -rn "31_000\|31000" src/` 只剩 `hub-timeout.ts:16` 一处定义（另有常量注释与 `platform/hub/README.md` 的说明文字，不是定义）。`git diff --stat -- src/features/speed-test/ src/platform/wechat/measurement-adapter.ts src/features/community/hub-write.ts` 为空。

## 文档

- `src/platform/hub/README.md:28`：「有有限请求时限」补成指向 `hub-timeout.ts` 的 `HUB_REQUEST_TIMEOUT_MS`。
- `docs/product/precision-speed.md`：**无需改**。该页只有测速的测量窗口数字（如「Hub 默认预算下共 40.7 秒」），没有 Hub 请求超时数字，与本次改动不冲突；测量窗口本次也未改。
- 待协调者决定的一处：`openspec/specs/speed-test-ranking/spec.md:13` 的「本仓四处客户端预算与说明它的注释 MUST 同步」描述的是旧机制（四处各自写）。现在是一处常量，要求本身（严格大于天花板、与本仓其它 Hub 调用一致）仍满足且更难违反；若要让规格措辞与实现一致，需要走 OpenSpec 变更流程，`openspec/specs/` 不在本工位可写路径内。
- 另一处既有漂移（未改，超出可写路径）：`src/features/ranking/anonymous-board-candidate.md:15` 仍写「5 秒和 64 KiB 的预算」，实际已是 31000ms。

## 改动文件

```
src/platform/wechat/hub-timeout.ts            (新增，唯一来源)
src/platform/wechat/hub-exchange.ts
src/platform/wechat/hub-trusted.ts
src/platform/wechat/community-media.ts
src/features/ranking/anonymous-board.ts
src/features/ranking/anonymous-comparison.ts
src/platform/hub/README.md
tests/hub-trusted/exchange.test.ts
tests/community-media-wechat/storage.test.ts
```

未改：`src/features/speed-test/**`、`src/platform/wechat/measurement-adapter.ts`、`src/features/community/hub-write.ts`、Hub 仓。
