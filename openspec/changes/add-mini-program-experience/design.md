# Design

## Context

单轮测速流程和测量契约由 `add-network-speed-test` 负责，本变更使用其测量状态和成功成绩。界面布局、状态映射和宿主实现在界面决策中维护。目标自有业务只使用同一 Miniapp Hub 配置。[旧云业务决策](cloud-delivery.md)仅记录历史，不是目标迁移、回退或验收指令。基线 `6865ea3aebac498e31776fd14485d4cf461085c6` 同路径原规格保留「跨设备撤回本人记录」「成绩字段无效或提交冲突」和旧云信封/兼容场景证据；现行保持跨设备本人撤回和确认冲突、去掉旧信封与传输。公开呈现不再含设备型号、网络类型（成绩用途最小化），本机仍有网络类型；原生详情仍有 IP，不写进成绩。 [正式设计](https://www.figma.com/design/h5kEfXMxmHn6mYVNgOKEPl/precision-speed?node-id=12-2749) · [界面决策](visual-delivery.md)

## Scaffold

- `src/pages/` 中的一级入口按测速、排行、社区、说明分别落在 `index/index`、`ranking/index`、`community/index`、`about/index`。历史保留列表和详情，当前网络保留详情，社区保留帖子详情和发布，举报处理保留列表和详情。这些入口由 weapp-vite 自动注册，页面内容和底部导航随功能开发接入。
- 测速各阶段都由测速页承载。刷新和错误状态属于对应页面，单位选择、登录、公开确认、附件选择和回复等弹层由所属流程承载。页面协调模块交互，业务状态归 `src/features/` 下的所属模块。历史保存在本机，排行和社区通过公开接口读取所需数据。
- Hub 权威负责当前应用/主体所有权、隐私、成绩、排行和社区。客户端保留 features 模块及原生能力，共用 Hub 唯一入口。社区由配对社区变更定义；成绩只交已确认本人私存版本、权威摘要和口径；社区独立登记、保存及展示 `userShared`，不得从榜单 `userShare` 或本机报告构造。

## Goals / Non-Goals

- 将本机数据、微信身份和公开内容分开管理，让基础功能可以独立使用。
- 保持模块的业务边界，移除旧云及其运行回退，不同时装配两套后端。单轮测速服务的采样、计时和接入由测速变更维护。

## Decisions

- **本机、私存与公开分开。** 本机保留完整成功，合格成绩按服务条款默认私下提交，是否保存到远端由 Hub 部署配置决定，客户端不提供用户开关；未开启保存时只保留本机。历史详情在原 Hub/应用/环境/主体查本人私有状态；无权威关联只显示本机。认领用当前账号和同应用原游客证据，逐条确认，登录不自动执行。排行预览和撤回各用同版动作。
- **业务操作触发身份校验。** 导航和草稿保留在客户端。需要身份时，由业务入口发起登录并返回原操作。拥有者和维护权限由服务端校验，失败时返回可由各页处理的业务结果。
- **排行查询区分记录与对比。** 列表和对比可以独立成功或失败。公开数据、有效期及样本按统一时间口径筛选，两种查询分别提供自己的更新时间。
- **网络详情独立。** 保留原生网络、信号、局域网与复制；公网自查移到本应用同一 Hub，进入详情即自动查一次本次连接所见出口（D-07：出口 IP 默认展示，不挂手动查询入口），不用旧独立供应商，不复用于选站或身份。保留超时、切网、测速期间互斥以及离页清除。
- **广告随业务状态判断。** 测速状态和页面业务内容由各自模块提供。广告模块根据状态决定加载和展示，广告加载失败可以在模块内消化。

## Risks / Trade-offs

- 真机和微信基础库可能提供不同的网络字段。验收覆盖字段可用、不可用和网络变化。
- 排行依赖主动公开的样本。验收单独覆盖空列表、样本不足和查询失败，确认基础测速与本机历史仍可用。
- 发布、撤回、删除、举报和下架可遇到重复提交或会话失效。按对应规格验证内容归属、重复操作和失败后的可重试状态。

## Migration Plan

不补传旧本机记录或迁旧云业务记录。直接替换服务适配并核源码和构建闭包，原生 UI 不因此退役。前端只跑本仓受影响替身、类型与构建，交用户手测，无先升旧云或双仓联调。

## Result HTTP Contract

根为 /api/v1/apps/{app}/precision-speed。资源 ID、roundId 和动作键采用规范小写 UUID v4，客户端仅用经验证的宿主安全随机源生成轮次和动作键。纯匿名入口不消费会话，客户端不带身份。一律 HTTPS、no-store、可信 x-request-id；沿用 {code,message,details}，无安全细节为 null，消费端严格核必要字段并接受相容新增字段。

**统一错误**：语法无效 JSON、畸形查询编码或损坏 HTTP 报文给 400 bad_request；语法有效但重复成员（含嵌套）、未知字段（含旧 `consentRevision`）、类型/值域/前置头或语义输入不符，给 422 invalid_input；禁止解析成会静默覆盖的 map 后再校验。此处沿受控社区“先读原始合法 JSON、再严格 DTO”的边界，不给重复成员单立业务码；重复查询键也为 422。认证失败 401 unauthorized（见下）；上榜未启用 403 leaderboard_disabled，匿名比较未启用 403 comparison_disabled，均为配置状态而非重试提示；应用未启用/不符、资源不存在或不属于当前主体 404 not_found；409 idempotency_conflict / revision_conflict / claim_conflict 仅返回有权归因的冲突；资格无效按 422 invalid_input，必要时安全 details.kind=result_ineligible；429 too_many_requests 带正秒 Retry-After；503 service_unavailable 不提示盲重试。保持 413/415 原边界，不输出坏字段原值、令牌或版本归属。

**仅产品结果路由的认证**：A 是既有 Authorization: Bearer <session>，原路径与解析、挑战、登录/撤销/失效行为不变；G 是单值 Authorization: PrecisionGuest <opaque>（按认证方案规则不区分 scheme 大小写，秘密区分大小写）。令牌由本站 results/guest-credentials 签发，高熵不透明、持久但有界、绑定 Hub 环境/应用 UUID/游客主体，仅证明身份，不承载上报权限；不作平台会话、社区写凭证、榜单会话或请求第三方节点。G/A 路由任选其一且不得降级；AG 仅在认领预览/确认及 claim 回执用一个有效 Bearer 加单值 X-Precision-Guest-Token，不能用两个 Authorization。其它成绩路由若带单个不适用的专用头则 422；重复 Authorization、折叠列表/逗号、AG 重复或缺失专用头、错误方案、无效或跨应用凭据均 401，绝不选首值或退成游客。

**挑战与客户端／OAS**：A 或 AG 401 仅 WWW-Authenticate: Bearer（AG 的缺/坏游客证据不触发自动登录或自动补签，须在原确认页处理）；任选 A/G 若已清楚选择 A 则保留原 Bearer challenge，已选 G 则仅 PrecisionGuest，缺头或无法选择时同时声明两个挑战（独立 header 值或等价列表）。登录专用路由收到 G 也是 401 Bearer。客户端依原请求模式区分 G 与 A/AG，游客失效只回到本机或重新获取游客凭证，不清账号会话、不触发现有登录拦截器；账号原登录/撤销流程照旧，失败不重放写。OAS 仅成绩标准路由新建 http scheme precisionGuest；A/G 用并列 Security Requirement（OR），AG 用原 bearer 与仅用于认领的 header apiKey 置于同一 requirement（AND）；匿名 security: []，未交付不发布。不得修改平台共用 auth、OAS Bearer 或其他路径。

上报开关不是用户级接口：是否保存成绩由 Hub 部署配置决定（D-01），不按主体区分，也没有 `/me/results/reporting` 一类主体级开关路由，客户端不读写它。

| Method / Path                                    | operationId                           | 权限                  | 请求 → 成功响应                                                                                                                                                                                                                                                                 |
| ------------------------------------------------ | ------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST `/results/guest-credentials`                | `issuePrecisionResultGuestCredential` | 匿名，无账号头        | 无正文 → 201 `{guestToken,expiresAtMs}`；只为本应用、不可预测、可撤销，无轮次和权限来自客户端                                                                                                                                                                                   |
| PUT `/results/{roundId}`                         | `savePrecisionResult`                 | G/A                   | `SaveBody={summary}`，轮次即幂等键；201 首写/200 同键同摘要，均 `Receipt` 含 `{resultId,revision,retainedUntilMs,comparisonKey}`；部署关闭远端保存时 200 `Receipt`，`result:{outcome:"disabled"}`，不落库                                                                       |
| GET `/me/results`                                | `listOwnPrecisionResults`             | G/A                   | `limit` 默认 20、1–50，`cursor` 可选 → 200 `{items:[PrivateResult],nextCursor,asOfMs}`，按 `completedAtMs DESC,resultId DESC`，每页重验本人、未到期                                                                                                                             |
| GET `/me/results/{resultId}`                     | `getOwnPrecisionResult`               | G/A                   | 无 → 200 `PrivateResult`                                                                                                                                                                                                                                                        |
| DELETE `/me/results/{resultId}`                  | `deleteOwnPrecisionResult`            | G/A                   | `X-Expected-Revision` + 动作键 → 200 `Receipt`，同事务退出私读、榜单、对比；不承诺备份物理消除                                                                                                                                                                                  |
| POST `/me/results/{resultId}/claim-previews`     | `previewPrecisionResultClaim`         | AG                    | 无正文 → 201 `{claimToken,expiresAtMs,resultId,revision,summary,retainedUntilMs}`，仅已有未过期同应用游客成绩、当前会话；客户端确认 UI 展示当前账号目标与历史留存，不批量                                                                                                       |
| PUT `/me/results/{resultId}/claim`               | `claimPrecisionResult`                | AG                    | `{claimToken}` + 动作键 → 200 `Receipt`；短票绑定应用、游客、原结果版、当前精确会话及该账号，取这些资格和领取期限最早；同票原动作才可查验/重放                                                                                                                                  |
| GET `/me/results/{resultId}/publication-preview` | `previewPrecisionResultPublication`   | A                     | 无 → 200 `{resultId,publicationRevision,state,publicItem,eligible,expiresAtMs}`；`eligible` 是这次能否公开，`publicItem` 是当前已公开项（首次上榜、已撤回等未公开时为 `null`），仍可识别可撤回的已公开版；`leaderboard_enabled=false` 时 403 leaderboard_disabled；此接口不发布 |
| PUT `/me/results/{resultId}/publication`         | `publishPrecisionResult`              | A                     | `{expectedPublicationRevision}` + 动作键 → 200 `Receipt`，含 `{resultId,publicationRevision,state,expiresAtMs}`；仅确认预览中的同一版及固定公开范围；`leaderboard_enabled=false` 时 403 leaderboard_disabled                                                                    |
| DELETE `/me/results/{resultId}/publication`      | `withdrawPrecisionResultPublication`  | A                     | `X-Expected-Publication-Revision` + 动作键 → 200 `Receipt`，含相同状态字段；已撤回/未公开按当前版幂等无副作用，不能撤掉未知新版；关榜后仍可撤回已公开的本人成绩                                                                                                                 |
| GET `/me/results/receipts/{action}/{key}`        | `getPrecisionResultReceipt`           | 原 G/A；claim 用原 AG | `action=save\|delete\|claim\|publish\|unpublish`，save 的 key 为 roundId，其他为原 `Idempotency-Key` → 200 `Receipt` 或 200 `{action,key,outcome:"unresolved"}`，后者不证明未提交；普通 404 不解释为确定失败                                                                    |
| GET `/leaderboard`                               | `listPrecisionLeaderboard`            | 匿名                  | `leaderboard_enabled=false` 时 403 leaderboard_disabled；启用时 `limit`/`cursor` 如上 → 200 `{items:[PublicItem],nextCursor,asOfMs}`，`downloadBps DESC,completedAtMs DESC,publishedAtMs DESC,publicationId DESC`，上行仅展示不参与排序                                         |
| POST `/leaderboard/comparisons`                  | `comparePrecisionLeaderboardSamples`  | 匿名                  | `comparison_enabled=false` 时 403 comparison_disabled；启用时 `{summary,comparisonKey?}` → 200 `{asOfMs,sampleCount,downloadPercentile,uploadPercentile}`；无写入、不缓存，使用 POST 避免读数或私有排除键进入 URL                                                               |

## DTO 与资格

- `Summary={nodeId,methodId,completedAtMs,downloadBps,uploadBps,latencyMs}`；`SaveBody={summary}`，只接受该字段，出现 `consentRevision` 或其他未知字段即 422。ID 1–128 ASCII `[A-Za-z0-9._-]`，网络读数采用正安全整数 bit/s（应用层有效字节 ×8 /有效秒，取最接近整数，半数向上）、延迟为非负整数毫秒（同取舍），完成时间为从轮次设备取得的 Unix 毫秒安全整数；小程序仅在展示时换 Mbps 或 MB/s 与取舍小数，百分位用原始 bit/s 整数。除业务明示的 canonical 字段外拒绝其他请求字段，不收网络制式、原 IP、设备/用户标识、网络标识、原始流量或候选内容。完成时间须不晚于 `now+max_future_skew_ms` 且满足 `now < completedAtMs+max_submit_age_ms`；部署配置允许保存且保存事务内未关闭。数值上限沿用采集侧 `Budget`，不另设登记上限。上述指标为设备报告，不是服务端测速证明。
- **远端保存开关**：是否保存合格成绩由 Hub 部署配置决定（`(deployment, app)` 级），不按主体区分，也没有用户级开关接口。关闭后 Hub 不再保存新轮次，关闭期间到达的保存返回 200 `Receipt` 且 `result:{outcome:"disabled"}`，不落库、不报错。配置在保存事务内最终复核，关闭与保存竞争以先提交者为准。关闭不删除既有私存、不自动撤榜、不影响已另行公开的帖子；重新开启不补传关闭期间的轮次。客户端只按 `disabled` 结果中性展示本轮未保存到远端，不提示用户去关闭或开启，也不能自己开或关。
- `PrivateResult={resultId,roundId,revision,summary,savedAtMs,retainedUntilMs,publication,comparisonKey}`，`publication={state:"notPublished"|"published"|"withdrawn"|"expired",publicationId,publicationRevision,expiresAtMs}`，无相应事实的 ID/截止为 null。登录者从本人列表按 `publicationId` 对照榜单，不在匿名榜单标出本人或附版本。`PublicItem={publicationId,nodeId,nodeLabel,methodId,completedAtMs,downloadBps,uploadBps,latencyMs,publishedAtMs,expiresAtMs,source:"userShare"}`，无 roundId、主体、设备或网络字段。`Receipt={action,key,outcome:"applied",appliedAtMs,result}` 为原主体可见的最小回执；delete 的 result 只含 `{resultId}`；save 在部署关闭远端保存时为 `{outcome:"disabled"}`；claim 为 `{resultId,revision,retainedUntilMs,comparisonKey}`。无权、已删除/到期的旧敏感回执不再回传摘要或键，原动作有权且仍在回执窗口时可降到脱敏 `{action,key,outcome:"applied",appliedAtMs,result:null}`；其余 unresolved/404，客户端不得据此复活旧状态。`revision` ≤128 ASCII token，不透明私存版本，认领、私有删除改变有效权属/版本；`publicationRevision` 是独立不透明上榜并发令牌，写入仍最终核本人和私存有效性，发布或撤榜不改该私存令牌。两者不互用，也不是社区帖的正安全整数 revision。公开投影同版等价动作不刷新发布时刻。
- 成绩域不为上报、上榜或比较保存用途/节点/方法登记行；读数上限沿用采集侧 `Budget`。社区自行管理独立附件用途登记，候选 ID、握手/测速成功、其他资格、旧清单/CloudBase 都不替代。私存 `retainedUntilMs=savedAtMs+retention_ms`（配置收短时不续期）；期满等号立即断读及公开，清理由可信有界作业另行完成。上榜固定截止 `completedAtMs+168h`，撤回再发不延长；私有保留提前结束也立即退出；发布/撤回/删除与榜单及比较投影同事务。`leaderboard_enabled=false` 时公开投影不对外提供，已公开记录保留可撤回状态；恢复开关后按原截止与状态继续，不自动重发。页面以服务端状态为准，失败保留本机，未知不假显示原操作成功。
- 比较不要求保存、登录或上榜；仅在用户主动查看比较并明示会发送本轮摘要后执行，拒绝则零请求。仅核 `summary`、数值及 168h 时窗，且 `comparison_enabled=true`；查询按同 app/node/method、当前有效的公开投影，在同一读快照中计算；匿名排除凭据 `comparisonKey` 是私存确认后才发给本人的高熵不透明用途键，仅绑定该应用、该结果和不可变摘要，只能从聚合中排除该本轮，不用于读写其它资源，匹配失败返回 422 通用 `invalid_input` 不暴露主体；未保存/未发布的本轮无样本可排，曾确认私存的本轮必须传键，未确认且不能排除已从其他端发布时先查原回执、显示不可比较，不用匿名公开 ID 猜排。少于 20：两百分位 `null`；否则各为 `floor(100 * strictlyLower/sampleCount)`，平分占分母；榜单退出的记录下一次查询不计。聚合响应不含私有或单条样本。客户端展示时清除已到期旧项，查询失败旧列表/比例标上次查询，不声称已离线验证当前可见性。

## 原动作、授权与存储边界

- 起测前固定当前部署、应用、主体、本机凭证实例和 `roundId`；是否保存由部署配置决定，客户端不固定告知或同意代次。异步派发及采用结果前复核同一上下文；远端保存不可用时，在途轮次只保留本机，不补传。换号或无法复原的重启只保留本机测量。已出站原请求的迟到回执不贴到新作用域。起测和完成事件沿用 [`add-network-speed-test`](../add-network-speed-test/design.md) 的轮次边界，不增加起测前取票往返，不将候选或握手视作完成。
- 回执不是当前部署配置状态；配置关闭时先停发再请求，失联标未确认。Hub 以当前身份、部署配置、可信时窗及原作用域保存，不能辨认完全重构的合法请求是否描述同一物理轮次；客户端不能把禁补传的责任转交给 Hub。

- 除匿名发票和只读预览外的显式动作需要动作键；签发游客凭据如响应未知，不返回/查找原游客秘密、不自动重签，孤儿凭据没有记录并按 TTL 清理；用户可明确重新开始，绝不替换已有已知游客主体。凭证在 Hub/应用 UUID/环境隔离，存有限期限的不透明高熵凭证与服务端摘要，按部署环境发行空间隔离，永不在 URL/日志；不可用时只用本机，不能重建原归属。游客在远端保存关闭时拒绝新写/重试，已有未到期成绩可读删或明确认领（产品告知此区别）；认领不重传、不重新公开，首个有效账号绑定永久不可改绑。认领后 G 不再读删该成绩，只在原 AG 窗口查原动作，其他账号即使拿到相同游客凭据也不能改绑。
- 结果写以 (应用, 原签发主体, roundId) 定位，认领只改变当前所有者，不改变原幂等归属；同轮同规范摘要在远端保存开启时重放，异摘要冲突，客户端同轮不因登出/换号或认领向新主体重写；服务器不会拿别的主体相同 roundId 推断归属或向其泄露原结果。保存回执查询也复验当前部署配置；认领后原 G 不再领到可读私有 resultId/键。显式动作以 (应用, 原主体, 动作, 原键) 占位并绑定原资源/请求摘要及必要精确会话；先验证原资格和作用域，同键等价返回原效果，不再执行，不同意图冲突。版本变更、配置关闭、删除/到期与事务效果排序；拒绝与完成回执不是同一状态；游标 opaque、完整性保护，绑定 app、读者/匿名投影、排序和查询，换作用域拒绝，不固定旧可见性。限额按应用/可验证主体/动作，匿名瞬时保护不得成为身份资料。
- 未确认只查原 `GET receipts` 或仍具原条件时有界同键重放；私传可以在远端保存开启时自动重试，认领/上榜/撤回/删除须重新确认仍是原动作才可重放，同版本变化则新预览新动作，不得把未知当未写。退出/换号/作用域变化丢弃确认与待发送；清理后保留最小防重墓碑至原允许写窗关闭，动作到期不复活。停新收/新发布时不试可能首次落地的写，已确认权限下保留读、查原回执、撤回、删除及到期。生产配置的具体值（`retention_ms`、凭证/票据/动作查证期限、保存时窗与时钟偏差、限流）须在启动时严格校验，未知键或非法值拒启，缺省值由代码提供。成绩候选不依赖测速目录新鲜、真实节点或社区可用。
- 社区只传 `attachment:{resultId,expectedRevision}`。此 `expectedRevision` 是上游私有 `revision` 不透明令牌（1–128 ASCII `[A-Za-z0-9._-]`），不解析为数字，不与帖外层 `expectedRevision` 或榜单令牌混用。成绩狭接口在同事务给当前同应用已登录本人提供仍有效、已确认、未删未过期私存 `{resultId,revision}`、权威规范 `Summary`、稳定摘要及登记口径版本；不读、不接客户端自报附件结果，也不从榜单、本机、候选或游客凭据推定。最终复核当前会话/私存/期限，与认领、删除串行。跨应用、非本人或无记录不交事实，当前版本冲突只给有权本人，依赖故障不降级。社区掌管独立附件登记、确认和同版存储/公开；按自身登记裁剪固定快照 `attachment:{source:"userShared",nodeLabel,downloadBps,uploadBps,latencyMs}`，没有成绩或轮次 ID、网络制式、IP、设备、原报告或额外字段。榜单继续独立使用 `source:"userShare"`；未上榜不妨碍合法附帖，上榜不授附件权。已另行公开的帖子快照不因撤榜、私存到期/删除或清本机而回写；帖子与榜单独立行权。
