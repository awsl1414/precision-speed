# 微信首页 V1 测速接线

首页从 `src/platform/wechat/speed-test-runtime.ts` 取得会话。`composeV1SpeedTest` 只认一个无凭据的 HTTPS DNS origin（含可选端口）及应用键（`VITE_PRECISION_SPEED_HUB_ORIGIN` / `VITE_PRECISION_SPEED_HUB_APP`）。配置信息本身不授予网络权限。固定微信装配只在 `VITE_PRECISION_SPEED_HUB_TRUSTED=1` 且配置合格时注入可信候选、测量与私存端口；门控关闭时两项配置即使都有值也只确认粗粒度连接，随后提示「测速服务暂不可用」，不会向候选目录或节点发送请求。保留可重试入口，不回退到旧应用根路径、静态节点、UAPI、旧 HTTP 协议或云。旧静态试验和成绩登记代码不参与首页 V1 路径。

## 组合契约

- 可信的候选 GET 端口绑定唯一配置的 origin；起测且未离线才发一次 `/api/v1/apps/{app}/precision-speed/candidates?useIpHint=false`。只有起测时独立设置已同意才传 `true`，缺该设置的装配显式返回不同意；首页不再以单轮按钮请求授权。未读取系统代理时不传 `hasSystemProxy`。设计文件只接受 `useIpHint` 与 `hasSystemProxy` 两个查询键、各至多一次，其余键或非字面布尔值一律 `422 invalid_input`，所以不要再传 `use_ip_hint`、`has_system_proxy` 之类旧键，也不要新增第三个键。端口必须在宿主层保证精确 TLS 目标、无跳转、无 cookie/会话/隐式凭据、无隐式重发、解码前限体及有界取消；接口不提供可选凭据或请求体。关闭生产装配不是这些特性的验证。
- 候选 DTO 先校验整批：批次级 `download` 必须是 `{url, source}`，`url` 是 https 绝对地址、无 query、无 fragment、指向一个文件，`source` 取 `direct` 或 `node`；缺失或不合形整批拒收，也不接受残留的候选级 `downloadUrl`（该字段已下线，不留「候选有就用候选」的双路径）。**部署方选择直链时，强烈建议该文件大于 1 GB（更好的是不小于「目标带宽 × 10 秒」，千兆下约 1.25 GB、万兆下约 12.5 GB）；这不是客户端强制的硬约束，但文件太小会让读数失去意义**：文件在小窗口内被读完时，客户端仍按已读字节与极短耗时结算，万兆网配 5 MB 文件会得到远超线路能力的读数；若文件小于 1 MiB 探测段，该方向直接无读数。节点方式（`source: "node"`）不受此限，它由节点按 `?size=` 现生成字节，与任何文件大小无关。支持键查询只筛出候选，适配器还须离线按完整地址和用途验证同一候选的许可、目标 AppID 和端点指纹。控制口只返回已确认的往返事实，HTTPS 与 WSS 不互代；选点耗时不充当正式延迟或 RTT。一个批次按契约接收 1–6 条候选；选点只并发探前五站共 1.2 秒，弱网探前两站共 2 秒，平手依 Hub 顺序。探测是单批并发，不是串行轮次，首屏等待由窗口决定、不随接收条数增长；并发数按宿主 WSS 并发建连能力封顶而不是按接收上界，因为同一条链路上并发握手越多，设备报出的往返越受排队影响。锁定后，同一站测三次正式往返取最小值（单次超时 2.5 秒），然后同轮有效下载、服务器实收上传。**下载源与 `candidates` 同级**：响应顶层的 `download` 是本轮唯一下载源，`source` 显式标出协议族（运维用 `download_source` 在直链与节点之间选，客户端按它分派、不回退），候选只声明 `socketUrl` 与 `uploadUrl`。下载源不参与候选的同源检查（直链与节点不是同一台主机），端点指纹也只覆盖 socket 与 upload，下载源随本轮 identity 绑定，换直链不会让同一节点分裂成两组指纹。下行按来源分派且只用单连接：直链（`direct`）按 `Range` 分段读取（段长自适应：首段 1 MiB 探测，宿主在传输中回调分块时取 64 MiB 上限、一个 10 秒窗口通常只发两段；宿主只在 `success` 交付正文时按剩余窗口留出完成余量），每段只接受 `206`，段间首尾相接累计字节；节点（`node`）按 `?size=` 分段串行下发：首段取节点最小正文 10 MiB，每段 `success` 后按「本段实测速率 × 剩余窗口 × 1/3」重估下一段并钳在 `[10 MiB, 64 MiB]`，每段只接受 `200`，段间累计字节。节点下行的段长不能取剩余预算一次下发：节点按 `size` 精确生成正文，10 GB 预算的正文在窗口内永远跑不完，`success` 不到、`onChunkReceived` 也不到（实测微信宿主对带 `Content-Length`、无 `Transfer-Encoding: chunked` 的响应不回调分块），到点时零字节只能判无读数。节点也认 `size` 不认 `Range`（`Range` 完全被忽略，只能靠响应自然结束），所以无法部分读取，只能按段串行：实测 10 MiB / 782 ms ≈ 107 Mbps，10 秒窗口可完成约 130 MiB。由此留下协议固有限制：下行低于约 8.4 Mbps 时首段跑不完，该方向没有读数，不在这里绕过。段长不能写成固定值：固定 32 MiB 时 350 Mbps 线路每 0.8 秒就重连一次，10 秒窗口重连十余次，真机读数降到 144 Mbps，而同一线路单连接可达 340 Mbps。实测评测两端单连接均已打满线路（直链 335 Mbps、节点 354 Mbps），四连接聚合速率不变、只会把流量放大四倍，因此不并发。结束判据只有截止时间与该方向字节预算：到点或用完预算就用已读字节结算并 abort 在途请求，不等 `success`、不看 `content-length`；直链回非 206 的段不按字节计数（`416` 表示源已读完）。仪表盘实时读数与方向结算共用同一窗口：起点是该方向开始传输的时刻，末点取末个有效事件，段间等待因此计入分母；宿主不回调分块时，段完成回调也会推进读数。读数是否失效由「本方向是否仍在传输」决定而不是「距上次发布多久」：适配器经 `PhaseLimits.onTransfer` 在「有请求在途 / 已无在途」之间翻转时上报一次（段与段是同步续发的，中间不报无传输），轮次层在有在途请求时不判空档；否则一段 2 秒以上的缓冲交付就会在仪表盘上刷成待测占位。请求显式带 `User-Agent`，因为部分直链主机对没有 UA 的请求回 403；直链 origin 必须与应用一起登记进 `requestdomain`，否则真机上每个下载请求都会失败。上传仍为单连接逐段发送。采集实现换版本时 `SPEEDTEST_CN_V3_ADAPTER_ID` 与 `SPEEDTEST_CN_V3_METHOD_ID` 必须一起改，Hub 候选下发的 `adapterId` 也要同步为同值：`authorize()` 只认这一值，两侧不同时前端会拒绝全部候选，首页暂时无法测速，直到 Hub 同步。无合格站、超时、不同代次的事实或方向失败不换站。每个方向正式窗口前先跑一段稳定期（上限 1.5 秒，只计流量、不产读数，预算不足 1 MiB 时跳过），让接入层带宽爬坡先结束；稳定期占用独立时间，不从方向窗口里扣。整轮上限由各阶段上限推导（读连接 1 秒 + 候选请求 2 秒 + 选点 1.2 秒 + 三次延迟各 2.5 秒 + 两方向稳定期各 1.5 秒 + Hub 下发的下行与上行窗口 + 6 秒调度余量，默认预算下 40.7 秒）：候选到达前只覆盖前序阶段，到达后按本批 `budget` 重算并重新挂表，因此前序阶段不会挤掉任一方向的窗口；快照有效期与整轮截止取较早者。429 有效等待期内不重发，届满仍需用户触发。
- 页面只拿 `home`。可信组合层可以绑定某次 `startRound()` 的句柄；其中 `completion` 只在同站同轮且有效时延和双向完结时给快照、端点指纹、测量轮次、站点、设备完成时间和原始字节/有效耗时。合成测试验证该事实不从 UI 值反推。可信完整事实可交给本机历史，写入失败仍展示读数并提示未保留。它不是私存或比较登记：私存工厂另需在这次主动起测捕获当前作用域，提供安全 UUIDv4、获准方法、独立保存登记与有效策略，在原上下文复核后发送；是否保存由 Hub 部署配置决定，客户端无用户开关，保存返回 `{outcome:"disabled"}` 时首页提示本轮未保存到远端。设备记录键不是私传 ID，适配键不是方法 ID。固定装配在联调门内注入可信测量与受信身份/私存端口：合格轮次在 `localResult` 后自动上报一次，正文只有 `summary` 与 `intent:"auto"`；换号、退出或凭证替换同步作废原轮，迟到回执不采用。上报按会话快照分档：成员走唯一 Bearer；`guest` 走 `Authorization: PrecisionGuest`，凭证由上报端口在首次需要时签发一次并缓存在端口实例内，不落盘、不进会话内核，也不当作身份断言；`unavailable` 不上报。凭证未签发完成的那一轮仍只存本机，之后同日内不再重签。签发 404/501 降级本机且不重试，429 按 `Retry-After` 退避，令牌或上报 401 只重签一次，重签不成本轮按未上报收敛；游客来源缺位时游客路径整体闭锁。上报返回 `confirmed` 回执后，组合层把回执（私存 `resultId`、`resultRevision`、`comparisonKey`、`retainedUntilMs`）、本次上报的 `summary` 与取得它的作用域标识绑定到本轮的本机记录（`localHistory.attachProvenance`），随后重算首页结果反馈；`disabled`、待确认、失败与超时都不绑定。公开入口与排行比较资格都只读这份绑定，比较侧实现见 `platform/wechat/hub-trusted.ts` 的 `readEvidence`。
- 前台页面隐藏（例如导航到详情或历史）不终止；首页卸载或现有 App Hide、粗粒度宿主切网/断网事件及手动取消先封存，再释放任务与计时。旧连接快照、候选或方向回执不能开启下一阶段。测速不借用详情 IP 或 Wi-Fi 身份；宿主未发同类型切换事件时不宣称可检测。

## 网络详情自查及恢复条件

公网出口自查与首页共用 `VITE_PRECISION_SPEED_HUB_ORIGIN` 和 `VITE_PRECISION_SPEED_HUB_APP`，但不经过候选目录、归属授权、B6、旧供应商或旧云。连接检查完成、设备未报告离线且未测速时，打开详情即自动查询一次（D-07：出口 IP 默认展示，不挂手动查询入口），向唯一的 `GET /api/v1/apps/{app}/precision-speed/public-egress` 查询。无查询参数、请求体、身份、会话或 Cookie。只接受来自精确 HTTPS 目标的 `200 application/json` 单字段 `{ "ipAddress": "…" }` 公网 IPv4 或 IPv6。失败（含 503、429）、超时或无合格入口均显示「暂不可用」，不自动重发；重试走页面既有的「刷新」。

固定微信装配在 `VITE_PRECISION_SPEED_HUB_TRUSTED=1` 且配置合格时，由 `hub-trusted` 的 `publicEgress` 交出同一个宿主 `wx.request` 出口的匿名 GET；`speed-test-runtime` 只在「配置有效 + 该端口存在」时把来源注入 `networkInformation`。缺受信装配（门控关闭或配置不合格）时公网字段仍为「暂不可用」且不发请求，也不会临时改用通用 `wx.request` 自建出口；页面没有查询按钮，常驻说明照常显示，设备字段和局域网 IP 的复制不受影响。

启用前，协调者须签收目标 AppID、基础库、renderer 及 iOS/Android 上的自查用途、`request` 合法域名和准确端口。先证明端口能校验实际 TLS 响应地址、禁止跳转、缓存、隐式凭据和重发，在缓冲前可靠限体 ≤4 KiB，并能在 ≤1200 ms 或退出时取消。再使用含该端口的构建确认默认展示前告知及无按钮、打开详情即单在途查询、切网（以可观测的切换为限）、离页或起测清除和取消、迟到不渲染、结束后自动恢复查询和完整复制。原始地址仅在当前详情内存显示和复制，不进首页、选站、历史、成绩、日志或追踪；Hub 和反代也不能缓存或记录来源和结果。记录验证版本和条件，不记录原始地址。内存夹具与编译页探针不能替代上述真实宿主证据。

## 本窗验证与用户手测边界

在隔离工作树只桥接现有离线依赖（无安装），用网络封锁运行本仓测试：

```sh
sandbox-exec -p '(version 1) (allow default) (deny network*)' ./node_modules/.bin/wv prepare
PS_CANDIDATE_FIXTURE=/path/to/ps-speed-score-reconciled.HE1rfb9i/fixture-v1.json \
  sandbox-exec -p '(version 1) (allow default) (deny network*)' node --test \
  tests/speed-test/candidate-core.test.ts tests/speed-test-home/{v1-home,release-runtime,rendered-start}.test.ts \
  tests/network-info/*.test.ts tests/speed-test-http/*.test.ts
tsc --ignoreConfig --noEmit --strict --skipLibCheck --allowImportingTsExtensions --module esnext --moduleResolution bundler --target es2022 --lib es2022 --types miniprogram-api-typings,weapp-vite/client src/platform/wechat/speed-test-runtime.ts
tsc --ignoreConfig --noEmit --strict --allowImportingTsExtensions --module nodenext --target es2022 --lib es2022 --types node tests/speed-test-home/v1-home.test.ts
VITE_PRECISION_SPEED_HUB_ORIGIN='https://hub.example.invalid' VITE_PRECISION_SPEED_HUB_APP='ps-a' \
  sandbox-exec -p '(version 1) (allow default) (deny network*)' ./node_modules/.bin/wv build --outDir .tmp/ps-v1-screen
git diff --check
```

固定的合成夹具校验 SHA-256，不复制到本仓。命令原先注入的 `VITE_PRECISION_CLOUD_ENV` 已随退云删除，`src/` 内无该键读取方；保留它会让读者以为构建仍有云环境分支。正向链路使用同一装配工厂的内存端口；固定发行装配的实际编译首页通过 Node 触发 UI 事件，检查不可用、待测/轮次/单位弹层和入口，未把替身放进默认构建。详情内存端口覆盖回执、限时和生命周期；实际编译详情页验证预告知、旧环境项即使有效也不启用入口、设备字段正常。旧 Hub HTTP 验收见 Git 基线（不作为现行验收）；Hub WIRE 报告仅为本窗的只读合同输入。B2 的 Node 测试位于 `tests/community-hashtags/`，不进入受管小程序类型检查；用 `pnpm typecheck` 校验应用。

用户手测需另行授权：首先在目标 AppID / 基础库 / renderer 上证明匿名候选端口来源、TLS、重定向目标零命中、零环境凭据/隐式重发、限体与取消边界；再核 WSS 两栏与精确端口许可、协议、计量和字节事实。通过后，用明确含该适配的构建在 iOS/Android 微信的 Wi-Fi/蜂窝覆盖实测、短窗、尾量、切网、后台和无事件的同类 Wi-Fi 缺口，至少两站并单列待测律动与导航的真实宿主证据。本窗未访问 Hub/节点、DevTools 或真机，不是整页、整包、退云、双仓或 3.2 验收。
