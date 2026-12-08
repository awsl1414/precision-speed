# 成绩私存：原轮绑定（内部候选）

`original-round.ts` 只负责起测作用域快照、合格完成与唯一保存意向、原回执防串；是否保存成绩由 Hub 部署配置决定，客户端不提供逐轮同意或用户开关。入口 `createOriginalRoundReporting(ports)` 由 [V1 组装](../../platform/speed-test/home-v1.ts)在显式注入可信端口时启用。首页只使用 `home`，不会把页面状态当作可信完成或远端权限。固定微信装配在 Hub 联调门内经 [`platform/wechat/reporting-port.ts`](../../platform/wechat/reporting-port.ts) 注入该端口：身份、唯一 Bearer、凭证到期与失效广播来自与历史页共用的受信装配；门控关闭或缺本人成绩出口时不注入，只保存本机。端口不私存成绩，也不读旧历史或排行服务。适用规格为 `add-mini-program-experience` 的 `speed-test-history`、`add-network-speed-test` 的测量边界与 `wire-result-reporting-ports` 的接线要求。

## 接线顺序

1. 每个单轮测速组合层只建一个工厂。在主动起测时（不要等选点或授权回调）调用 `startRound()`，其先捕获**身份绑定**（部署、API 目标、应用、主体类型与 ID、政策窗；不含任何凭证）、取注入的安全 UUIDv4，再同步启动注入的测量组合层。绑定只需要身份，所以它不会因为「凭证还没到手」失败，测速也从不等待签发。无当前作用域、缺政策或无安全随机源时仍起测。新轮作废前轮控制句柄；取消、离页、后台或已观测切网先调用当轮 `cancel()`，再由测量层释放宿主资源。不要将工厂复用为跨轮历史索引。
2. `readBinding()` 由身份的可信接入合成，只有确认同一部署及 API 目标、应用 UUID、主体类型及 ID 和批准政策时才返回；`resolveCredential(binding, deadlineMs)` 在**提交阶段**按同一份绑定解析凭证（成员现取会话凭据，游客缺令牌时等待签发，上限是本轮窗口剩余与一次 Hub 请求超时中较小者）。两件事分开是必须的：把「这轮属于谁」和「手上有没有凭证」压进同一个同步捕获点，游客凭证尚未签到时本轮就会被判为不可上报，而签发通常几百毫秒后就完成了。`credentialInstance` 和 `continuity` 属于凭证而非身份：换凭证不换身份，所以它们不出现在绑定里，也不会让已经在测的轮次作废（凭证替换由 `invalidateAuthorization()` 的失效广播处理）。两者都是进程内无秘密的引用标记，不能是 token、token 容器或 token 摘要。前者在凭证更替时换引用；后者在任何离开原上下文的事件换引用，即使紧接着切回同账号/应用/部署；同一上下文连续期间保持引用稳定。发生退出、换号、部署/应用切换、凭证丢失或替换等失效事件时，同步调用 `invalidateAuthorization()`；授权源停止返回旧作用域后，迟到回执也不能恢复。工厂不会查询授权、触发登录、清理会话或签发游客凭证；解析凭证与等待签发都由端口在提交阶段完成。注入可信绝对毫秒时钟和已获准的政策截止、提交年龄及查证窗口，不使用夹具值或本机缓存默认放行。游客凭证的签发与缓存**不在这里**，而在固定微信端口 `platform/wechat/reporting-port.ts`：该端口对 `guest` 主体在提交阶段需要时签发一次 `PrecisionGuest` 凭证并缓存在端口实例内（不落盘、不进会话内核），凭证是上报专用的匿名归属桶，不是对用户身份的判断；成员仍只走唯一 Bearer，`unavailable` 快照不上报。缓存丢失（页面重载、端口重建）只会让下一次提交重新签发，不会再出现「首轮只存本机」。
3. `startMeasurement(generation)` 是**可信测量组合端口**。现有 `measureCandidate` 已在其授权适配和预算边界内核双向有效结束、下载有效字节、同轮上传实收、快照/端点/轮次匹配，返回 `complete` 时只带双向 `bytes/elapsedMs/limited`，不交报送所需的完整组合事实。接线时须由启动该轮、持有锁定选站/方法和唯一回调代次的组合层，仅对仍有效的该次 `complete` 加上原 `generation` 引用、锁定站点 `nodeId`、已核口径的 `methodId`、设备完成时间和该方法确证的 `latencyMs`，形成 `QualifiedCompletion`。需保有该操作与候选快照、端点和原轮的来源绑定；没有有效时延、换站、迟到、单向、握手、send 成功或探活一律不产出该事实。仅注入独立、获准的上报登记及数值上限，不能从测量候选或 UI 反推登记；未登记不影响合格本机。模块从双向有效字节及耗时计算整数 bit/s，不读 UI 的 Mbps/MB/s 或舍入值；Summary 不带网络类型、IP、原始流量、身份或节点连接数据。页面自造结构可绕过类型，本边界依赖受控组装，**不认证任意修改客户端或真实物理轮次**。
4. 本机在独立的 V1 可信完成门保存原读数，不依赖 `localResult`、注册、出站或回执。组合层在 `localResult` 完成后调用一次 `dispatch()`，只有 `ready` 会出站；重复调用不会再 PUT。远端端口只接 `binding`/原 `roundId`/本轮窗口截止/围栏和冻结 `SaveBody`，绝不传 token 给成绩核心。`SaveBody` 只含 `summary` 与 `intent`（测速结束固定 `auto`）；发送前用 `isSaveBody` 再核字段集合，旧 `consentRevision` 之类多余字段绝不出站。真实适配器以后只接已准入 Hub 产品路径，认证所有者在最终出站（排队或拦截器完成之后）先解析凭证、再用该凭证调用 `authorizeSend(credential)`，返回 `true` 后须**同一同步段**绑定该凭证并发出一次，不得再次等待、换凭证、降级或走自动登录重放。「不得有 await」只约束 `authorizeSend → requestOnce` 这一段（它防的是凭证 TOCTOU）；等待签发发生在解析凭证那一步，且只发生在提交阶段。若返回 `false` 不发。适配器须用实际请求作用域标记 `ScopedResponse.scope`，不可从响应 JSON 或当前活跃账号抄取。端口负责有界网络超时、规范 HTTPS/no-store 路由及响应解码；此处只核业务回执。已发出的旧请求可能在 Hub 提交，本机围栏只保证不采用已无权的回执。
5. 只认原作用域/原键的 200/201 `save` 已应用回执（查证只认 200），含有效 `appliedAtMs`、结果 UUID、私存 revision、未过期留存截止和非空不透明比较键，允许相容新增字段。上报开关关闭时 Hub 返回 200 `{outcome:"disabled"}` 且不落库；模块以 `disabled` 状态报告，不进入待核，也不当作已保存。无确知的结果为 `pending`，用户可在原作用域及查证窗内主动调用 `checkReceipt()`；一次一查，只 GET 原 `save` 回执，不读资源列表猜结果。普通 404、`unresolved`、脱敏、坏回执或网络异常不推断未写。已失效、被取消或过期时不展示关联；本候选不持久化关联、不做重放、后台重试、自动查询或刷新。将来若持久化已确认关联，须只写原本机记录及原作用域，当前本人状态和行权另走权威读路径，不把 `status()` 快照当跨页、跨账户长期凭据。

V1 注入的 `reporting` 端口明确绑定候选配置的应用键和 API origin，以及已核实的应用 UUID、部署和授权源。`subscribeInvalidation` 须同步通知换号、断开连续性等；无法订阅则当轮纯本机。只有原轮绑定重新通过后，`resolveApprovedMethod(binding, completion)` 才按锁定站点、端点指纹和该次受准入测量的独立口径返回方法，且保存登记另验。它不是候选资格推定：方法与数值上限来自本装配登记的口径令牌（`SPEEDTEST_CN_V3_METHOD_ID`）和部署读数上限，不随候选或页面变化。Hub 定稿契约已删除节点/方法登记表，改为部署配置 `results.max_{download,upload}_bps`、`max_latency_ms`；微信端口按契约默认值注入（提交窗 `retention_ms` 30 天、查证窗 `receipt_ttl_ms` 7 天、读数上限 8e9/8e8/6000），部署调小时本端只会更早放弃。组合层仅向可信调用方提供当轮回执查证及短暂状态信号，不持久化远端结果、比较键或联系，也不向首页添加未接线的私存操作。

## 远端保存关闭时的展示

远端保存是否开启是 Hub 部署配置，客户端不再读写下 `GET/PUT /me/results/reporting`，也不在说明页提供开关。保存返回 200 `{outcome:"disabled"}` 时，`original-round.ts` 以 `disabled` 状态报告（不进入待核、不重复发送、不当作已保存），首页对当轮显示「本轮成绩未保存到远端」。",

## 本仓定向证据

`PS_CANDIDATE_FIXTURE` 指向冻结 `ps-speed-score-reconciled.HE1rfb9i/fixture-v1.json`（测试校验摘要）。传输、时钟、随机源、登记、身份与适配控制全部为合成替身；测试不访问站点或 Hub。严格 TypeScript 使用已有 `tsc` 和 Node 类型声明，无需安装依赖：

```sh
PS_CANDIDATE_FIXTURE=/path/to/fixture-v1.json node --test tests/result-reporting/*.test.ts tests/speed-test/candidate-core.test.ts
tsc --ignoreConfig --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --target es2022 --module nodenext --allowImportingTsExtensions src/features/result-reporting/*.ts
tsc --ignoreConfig --noEmit --strict --exactOptionalPropertyTypes --target es2022 --module nodenext --allowImportingTsExtensions --types node --typeRoots /path/to/node_modules/@types tests/result-reporting/original-round.test.ts
```

`reporting-contract.test.ts` 与 `original-round.test.ts` 不依赖冻结夹具，可在本仓直接运行。第二条覆盖成绩源码的更严格索引检查；第三条穿过现有测量 DTO，未开启 `noUncheckedIndexedAccess`（该 DTO 的数组取值尚不满足此选项）。`tests/speed-test-home/v1-home.test.ts` 覆盖首页起测至本机历史与私存围栏的独立路径，使用真实微信存储适配器和内存 wx 替身。正向私存仍只在内存端口内。真实微信、WSS 协议、正式身份/登记、本人状态及 Hub 事务/部署均未接线或验证；不替代阶段验收。
