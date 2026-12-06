# 节点下行拿不到读数：修复报告

基线 `dev@7cace29`，工作树 `new-child` / `fix-node-download`。只改节点分支，未触碰直链协议与 Hub 契约。

## 1. 根因确认

`requestNode()` 把**本方向全部剩余预算**当作 `?size=`：

```ts
url: `${endpoint.url}?size=${maxBytes}&r=${random()}`,   // maxBytes = 10 GB
```

节点按 `size` 精确生成正文（实测：`0 < size ≤ 10 MiB` 抬到 10 MiB，`size > 10 MiB` 精确返回，`Range` 完全被忽略），于是 10 GB 正文在 10 秒窗口内永远不结束：

1. `success` 只在响应完整结束时触发 → 不触发；
2. 微信宿主对非 chunked 响应不回调 `onChunkReceived`（`openspec/changes/per-batch-download-source/tasks.md` 5.1 的未验证项，本次抓包给出否定答案）→ `nodeBytes` 恒为 0；
3. 到点 `settle()` → `bytes <= 0` → `fail()`；
4. `candidate-measurement.ts` 的 `clock.now() >= deadlineMs` 把它归类为 `timeout`；
5. UI 显示「连接超时，请检查网络后重试。」。

预热之所以成功，是因为 `size` 被节点抬到 10 MiB 最小粒度、782 ms 就跑完了，与正式测量的机制不同。

## 2. 改动文件与理由

| 文件 | 关键位置 | 理由 |
| --- | --- | --- |
| `src/platform/wechat/measurement-adapter.ts` | `:51` `DOWNLOAD_NODE_MIN_SEGMENT_BYTES`、`:53` `DOWNLOAD_NODE_MAX_SEGMENT_BYTES` | 新增节点段长下限 10 MiB（节点真正会下发的最小正文）与上限 64 MiB（与直链同口径的内存峰值）。 |
| 同上 | `:46-53` `DOWNLOAD_MARKER` 注释 | 修正错误结论。原文写「剩余预算低于粒度时节点只回八字节」，实测 `size=1` 仍回 10 MiB，只有 `size` 缺失或为 `0` 才回 8 字节标记。 |
| 同上 | `:22-26` 文件头协议说明 | 原注释写「节点用一次请求按剩余预算精确下发」，与实测和现在的实现都相反，改为「认 `size` 不认 `Range`，按段串行」。同时写明 `DOWNLOAD_BUFFERED_SEGMENT_SHARE` 在节点路径恒定生效（宿主不回调分块）。 |
| 同上 | `:389-392` 节点状态量 | `nodeBytes`（已完整返回的段之和）+ `nodeSegmentBytes`（在途段已收分块）+ `nodeNextSegmentBytes` / `nodeSegmentSentAt`（速率重估）。 |
| 同上 | `:465` `settleNodeCompleted()` | 某段非 200 或回存活标记时，只用已完整返回的段结算；首段命中才判无读数。 |
| 同上 | `:607` `requestNode()` | 分段串行入口：段长钳到节点粒度、每段重新挂 `success`、成功即累加并递归发下一段。 |
| 同上 | `:647-691` 节点 `success` | 段完成 → `nodeBytes += max(在途分块, 正文长度)` → 达预算即结算 → 否则按本段实测速率重估下一段。 |
| 同上 | `:693-716` 节点 `onChunkReceived` | 保留可选分块计数（宿主若回调仍会计入在途段），但**不作为结算前提**：不回调时恒为 0，到点只结算已完成段。 |
| `tests/speed-test-measurement/fixture.ts` | `:111-113` `chunked: false` | 让替身能模拟实测宿主：不注册 `onChunkReceived`，证明下行结算不依赖它。 |
| `tests/speed-test-measurement/adapter.test.ts` | `:316-334` 节点用例工具；`:331`、`:370`、`:394`、`:404`、`:441` | 5 条节点用例，见第 5 节。原有 `:461` 分块结算用例保留（仍成立）。 |
| `src/platform/speed-test/README.md` | 组合契约段 | 节点口径改为分段串行，写明段长参数、不依赖分块、`Range` 被忽略的固有限制。 |
| `src/features/speed-test/CANDIDATE-CORE.md` | 适配器边界段、结算段 | 同上，并补「已读字节」按来源分口径（直链含在途分块，节点只含已完成段）。 |
| `openspec/changes/per-batch-download-source/specs/network-speed-test/spec.md` | `Requirement: 下行按来源分派` | 节点 requirement 由「一次请求按剩余预算精确下发」改为「分段串行」，新增场景「节点按 size 分段串行下发」；UA 门槛保留为 requirement。 |
| `openspec/changes/per-batch-download-source/tasks.md` | 5.1 / 5.2 勾选；新增第 6 节 | 5.1 写明实测结论（不回分块）；5.2 写明 UA 透传证据；第 6 节记录本次修复与未做的真机复验。 |
| `docs/product/precision-speed.md` | 第 66 行测量段说明 | 产品文档的节点口径同步为分段串行。 |

未改动：`direct` 直链分支逻辑、`candidate-round-contract.ts`（节点段长常量属节点私有，无需上提到契约层）、任何 Hub 代码。

## 3. 节点分段策略的参数选择依据

```text
首段 size           = 10 MiB（节点最小下发正文）
后续段 size         = clamp(本段实测速率 × 剩余窗口 × 1/3, 10 MiB, 64 MiB)
到点结算            = 已完整返回的段之和（钳到 maxBytes）
```

- **首段 10 MiB**：节点对 `(0, 10 MiB]` 的 `size` 一律回 10 MiB，请求更小也拿不到更小正文，所以 10 MiB 既是唯一下限也是唯一能让 `success` 在 200 ms–2 s 内返回的量。实测 10 MiB / 782 ms ≈ 107 Mbps，10 秒窗口可完成约 130 MiB。
- **后续段用 1/3 余量而非填满窗口**：节点路径实测拿不到 `onChunkReceived`，到点时**未完成的段会被整段丢弃**（字节只在 `success` 到达）。沿用直链 buffered 模式已验证的 `DOWNLOAD_BUFFERED_SEGMENT_SHARE = 1/3`，给整段留 3 倍完成余量，避免末段白跑。节点路径因此**不使用**直链的「有分块就取上限」分支。
- **上限 64 MiB**：与直链一致，是宿主为一整段准备连续正文的内存上界。
- **剩余预算低于 10 MiB 时仍按 10 MiB 请求**：节点不接受更小的正文，请求写 4096 只是让响应形状依赖服务端「抬到粒度」的行为；结算再钳到 `maxBytes`，多到的字节不计入样本（预热对 512 KiB 预算就是这种情形）。

留下的协议固有限制（已在注释、README、规格与任务里写明，未尝试绕过）：**下行低于约 8.4 Mbps（10 MiB / 10 秒）时首段跑不完，该方向没有读数。** `Range` 被节点完全忽略（实测 `Range: bytes=0-1048575` + `size=104857600` 仍回 200 + 完整 100 MB），无法部分读取。

## 4. 验证结果

| 命令 | 结果 |
| --- | --- |
| `pnpm lint` | **0 errors**，10 warnings（全部为未触碰文件里的既有 `ts/no-use-before-define`，基线一致） |
| `pnpm typecheck` | 通过（`vue-tsc --noEmit`，无输出） |
| `node --test tests/` | **tests 564 / pass 519 / fail 0 / skipped 45**（基线 553，本变更加 3 条节点用例） |
| `pnpm spec` | 16 passed / 0 failed（16 items） |
| `pnpm build` | 成功（门控关闭时受信装配按设计被消除，与既有行为一致） |
| `git diff --check` | 无空白问题 |

产物侧核对：用受信配置构建到 `.tmp/ps-node-segment` 后，`weapp-vendors/wevu-runtime.js` 内含 `10485760`（10 MiB 下限）、`67108864`（64 MiB 上限）与节点请求模板 `size=${d}&r=${s()}`，确认修复进入了真实产物而不只停在源码。

## 5. 新增/改写的节点用例

1. `:331` 分段串行：首段请求 `?size=10485760`、不带 `Range`；`success` 后立刻发第二段，段长按 10 MiB / 782 ms × 剩余窗口 × 1/3 放大且不超过 64 MiB；到点只用已完成两段结算，第三段 abort。
2. `:370` **不依赖 `onChunkReceived`**：替身不提供该回调，仅靠两段 `success` 仍产出读数。
3. `:394` 首段在窗口内没跑完 → 零字节 → 失败并 abort。
4. `:404` 正文优先于分块累计（不重复计数）；八字节 `download` 标记、非 `200`、无正文均失败。
5. `:441` 剩余预算（4096）低于节点粒度时仍按 10 MiB 请求，结算钳到预算。

## 6. 真机验证状态

**未做真机验证。**

本机确实具备 `adb`（已连接设备 `81364242`）与微信开发者工具（`/opt/wechat-devtools-linux`，`wv ide doctor` 报 `login: true`），但无法完成节点实测：

- 本工作树没有 `VITE_PRECISION_SPEED_HUB_*` 配置，也没有 `.env.local`。门控 `VITE_PRECISION_SPEED_HUB_TRUSTED` 不是 `1` 即闭锁，构建产物里根本没有受信装配（已核对：`grep speedtest dist` 为空），页面走到「测速服务暂不可用」，不会发出任何候选或节点请求。
- 即便临时注入受信配置，候选与本轮下载源都由 Miniapp Hub 下发，需要一个可用的 Hub 部署与一个认 `?size=` 的节点；两者都不在本工作树内，也没有可用的环境凭据。

因此真机复验需要在含测速节点的部署下，用受信构建重跑一轮并抓包核对「`/download` 是按 10 MiB 起的多段串行、每段 200 且在窗口内结束」。该缺口已记在 `tasks.md` 6.4（未勾选）。

## 7. 备注

- `pi-lens` 报 `src/platform/wechat/measurement-adapter.ts:200` 的 `ast-grep:no-unknown-returns`（`fact(): unknown`）是**基线已有**的共享代码（HEAD 里同一函数在 `:193`），不在节点分支内；修它要改共享事实签名并会与另一工位 `drop-campus-mirror` 的改动冲突，本次未动。
