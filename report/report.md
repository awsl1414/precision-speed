# W10 前端联调报告

分支 `awsl1414/w10-frontend-live`，基线 `2cdcdd2`。本文档记录本次联调中发现并修复的问题、验证方式与遗留事项。

## 一、已修复

### 1. 删除帖子失败（Hub 回 422）

**现象**：帖子详情页点删除，确认弹窗显示「暂时无法完成操作，请稍后重试」。

**根因**：契约里 `DELETE /community/posts/{postId}` 的 `Idempotency-Key` 是 `required`，前端两层都没发：

- `src/features/community/hub-r7-client.ts` 用 `if (method !== 'DELETE')` 显式跳过动作键；
- `src/platform/hub/community-port.ts` 的 `scopedRequest` 对 DELETE 也不把动作键写进放行头，末尾的未知头检查还会把带键的请求本地拒发。

**改动**：所有写方法都带动作键；`scopedRequest` 的 DELETE 分支按调用方提供的转发，并对「需要 `X-Expected-Revision` 的路由」强制要求动作键（缺键本地拦下，不再白跑一趟换 422）。草稿图片取消仍不带键（契约本来就不要）。

**验证**：Hub 日志出现 `DELETE …/posts/{postId}` `status=200`（此前 14 次全为 422）。新增 `tests/hub-contract/community-port-request.test.ts`（7 条）——`scopedRequest` 此前**零测试覆盖**，这正是该缺陷能上线的直接原因。

### 2. 带图发帖：配图 URL 多拼一段前缀

**现象**：选图后必然「上传失败」，Hub 侧没有任何配图请求。

**根因**：`createHubMediaSend` 把路径拼成 `${base}${pathPrefix}${request.path}`，而 `request.path` 已由 `communityMediaPath` 带上 `/precision-speed/community`，于是变成 `…/precision-speed/community/precision-speed/community/…`。实测该地址回 404，单段前缀回 401（路由存在）。

**改动**：改为 `${base}${request.path}`，与 `communityMediaUrl` 同范式；删掉随之无用的 `pathPrefix` 选项。

**验证**：用真实模块比对，拼出的 URL 与 `communityMediaUrl` 完全一致。

### 3. 带图发帖：私有上传地址校验错

**根因**：Hub 签发的是 `/api/v1/apps/{app}/platform/files/{uploadId}`（含应用根），而客户端只认裸 `/platform/files/`，永远匹配不上。

**改动**：校验统一收敛到回包解析处 `hub-media-contract.ts:readImageSlots`（单一来源）。新规则要求「应用根前缀 + 正好一段 uploadId」，裸前缀、跨应用、多路径段全部拒绝；`uploaded: true` 且 `uploadUrl` 为空的已封存分支保留。

### 4. 带图发帖：字节上传 401（宿主上传 API 拿不到 Bearer）

**现象**：预留成功，字节上传回 401。

**根因**：`wx.uploadFile` 由小程序宿主直接发请求，不经过会话内核的 `requestOnce`，因此没有 `Authorization`。而真实 Bearer 只存在于平台端口内部——`IdentityCredential.sessionToken` 是 `hub:${generation}:${userId}` 这样的本地句柄，**不是** Bearer。

**改动**：`HubCommunityPort` 增加 `authorizationHeaders()`（与 `requestOnce` 复用同一份 `current`，并判定 `available && !transitioning`），经 `HubCommunityMedia.authorization` 交给平台层的上传适配。取不到授权头时按 `auth-required` 本地失败，**不匿名发送**。令牌没有进入业务层。

### 5. 带图发帖：预留 201 被当成失败

**根因**：契约里预留有两个成功码（首签 `201`、同键重放 `200`），客户端只认 `200`。服务端已落库并签发槽位，客户端在状态码比较处判死，页面显示「上传失败」。

**改动**：`write()` 的状态码参数改为接受集合，预留调用点改为 `[200, 201]`；完成与取消保持单值 `200`（核对 openapi 后确认那三条只有 200）。

**验证**：新增用例「预留首次签发返回 201 视为成功」；产物中确认实际运行的是 `,[200,201],`。

### 6. 测速结果无法公开：分类缺失与误判

**现象**：测速完成后结果区显示「这轮成绩还没有远端保存回执」，用户按提示去「测速历史」找不到可公开对象；后续版本又出现过「测速过程中切换了账号」——而用户并未换号。

**根因**（两层）：

- 上报的放弃路径多处不写失败分类，页面只能落到通用文案；
- 「主体变了（真换号）」与「登录状态变了（游客→成员、重新登录）」被归成同一类 `scope-mismatch`。

**改动**：

- `abandonReporting(reason)` 接受原因；补齐 `uuid-unavailable`、`out-of-window`、`not-registered`、`session-renewed` 四个分类；
- `recheck()` 用 `subjectKind` 区分：同一成员被换成另一成员 → `scope-mismatch`；登录状态本身变化 → `session-renewed`；
- 会话作废（退出/401/凭证刷新）不再静默放弃，记 `session-renewed`；
- `!sent`（请求没被端口放行）先读端口已记原因，缺失时兜底 `unavailable/outbound`，不覆盖更具体的原因；
- `sending` 超窗按 `sendEnd` 来源区分 `out-of-window` 与 `credential-expired`；
- 通用文案不再把用户指向「测速历史」（那一轮从未保存），改为「在登录状态下重新测速一次」。

### 7. 删除帖子后停在「内容已不可用」

**根因**：删除成功后仍调用 `markMissing()` 把当前页切成空态。

**改动**：改为 `goBack('community')`——有页面栈则返回，深链进入则切到社区 tab；列表侧已由 `removePublicPost` 剔除该帖。

### 8. `.worktreeinclude` 缺 DevTools 私有配置

**根因**：新 worktree 没有 `project.private.config.json`，`wv dev` 会新建只含 `setting.compileHotReLoad` 的最小文件，DevTools 回落到默认基础库（实测 3.13.2 vs 主树 3.18.1）。

**改动**：`.worktreeinclude` 增加该条目（**不含** `dist/`——构建产物跨 worktree 复制会带过期内容，且属于不可写路径）。

## 二、新增的观测能力

**媒体诊断开关** `VITE_PRECISION_SPEED_MEDIA_DIAGNOSTICS=1`（默认关闭）：

```
[media] reserve status=201 expected=200|201 local=… image=… issues=[1] images/invalid
```

- 覆盖 `reserve` / `upload` / `complete` / `cancel` / `response` 五个阶段；
- 记录 Hub 的 `code` 与逐项 `details.issues`，以及状态码不符时的 `expected`；
- **只记响应侧，不记请求体**（预留正文含 `uploadGrant`，属出站凭据）；
- 附带 `reportResponseShape`：解析静默失败时输出回包**键名**，不输出值。

**摇树证明**：`tests/community-media/rendered-media-diagnostics.test.ts` 编译真实正式产物后逐文件搜索，断言产物里既无 `[media]` 前缀也无开关名。只读代码无法证明摇树。

## 三、待补事项

- [ ] **删除后回退的页面级用例**：详情页目前没有页面级测试基建，本次改动靠手动验收，重构时可能被无意改回。
- [ ] **错误面分类**：配图失败的页面文案仍把「未登录 / 凭证过期 / 解析不认 / 字段不合法」塌成「上传失败」，需要分开。等字节上传闭环后做。
- [ ] **B1：同一成员会话换代不再作废本轮**：成员身份不变、仅登录态刷新时，按起测捕获的绑定继续保存，出站用当前凭证，响应归属仍按捕获的绑定核。
- [ ] **B2：游客起测 → 途中登录**：需先给游客令牌一个生命期明确的存放位置，否则「保存成功却永远认领不了」，比现在更糟。`claim: false` 的结构性原因见下。
- [ ] **认领链路**：`PUT /me/results/{resultId}/claim` 要求 `X-Precision-Guest-Token`，而游客令牌目前只在 `reporting-port.ts` 内存态存在且被显式设计为「不落盘、不进会话内核」，因此 `hub-trusted.ts` 写死 `claim: false`。这是需要单独设计决定的特性，不是接线遗漏。

## 四、验证方式与基线

每条修改都跑了：

```sh
timeout 180 pnpm typecheck
timeout 300 pnpm lint
timeout 600 pnpm test
```

当前结果：`typecheck` 通过；`lint` `0 errors, 10 warnings`（与基线一致，均为既有的 `no-use-before-define`）；`test` `770 tests / 721 pass / 0 fail / 49 skipped`。基线为 `747 / 702 / 45`；新增用例中除 4 条依赖外部候选夹具（`PS_CANDIDATE_FIXTURE` 未设，与基线同一批 skip）外均实际执行。

## 五、过程复盘

本次有多处判断先错后被证据纠正，记录在此以免重蹈：

| 判断                                   | 结果               | 纠正依据                               |
| -------------------------------------- | ------------------ | -------------------------------------- |
| 配图失败是 `createRoundId` 返回非 UUID | 错                 | 上报轮次 id 与首页状态 id 是两条独立线 |
| 「严格校验静默丢弃合法回包」是本次主因 | 错                 | 字段与数量都对，真因是状态码只认 200   |
| 需要再跑一轮才能区分静默路径           | 对，但已有证据足够 | 应有先读 `write` 的状态码参数          |
| 设备与 Hub 时钟偏移导致槽位过期        | 错                 | 实测只差约 1 分钟                      |

共同点：**在没有直接观测的地方做推断**。对照实验（1:1 对应）与读取真实实现，比推断可靠；诊断开关要覆盖到状态码层，而不只是解析层。
