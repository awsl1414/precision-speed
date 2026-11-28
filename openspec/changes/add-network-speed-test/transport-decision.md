# 测速服务与 AppService 测量契约

## 决策与证据

首版由项目运营自己的测速服务，部署到中国大陆 CloudBase 云托管，使用独立的已备案子域名，通过 HTTP 网关直连 HTTPS。AppService 用 `wx.request` 完成一轮测量。同一轮固定一个配置和 HTTPS origin，延迟、下载、上传使用同一服务版本。先在开发环境用 Node HTTP 服务和内存时钟替身落实协议。CloudBase 网关如无法保留字节契约、可控流量、取消或可信出口 IP，由项目在大陆自有主机部署同一个容器和协议，沿用相同的客户端适配和验收。应用业务的云开发入口单独配置。 [CloudBase HTTP 访问](https://docs.cloudbase.net/run/develop/access/client) · [微信网络要求](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)

| 选项 | 裁决 |
| --- | --- |
| 可控本地服务 | 用同一 HTTP 实现跑回环地址的协议测试。注入进程内适配、可控时钟和连接事件测试核心。IDE 可用进程内替身验收页面流程。需要验证真实 HTTPS 或真机时使用项目有权控制的已备案测试域名。 |
| CloudBase 云托管 HTTPS | 首选生产部署。托管容器和网关适合仓库的微信云开发约定，并允许用同一 HTTP 协议迁移。账号实际网关路由、包体与响应限制、计费、代理行为和实例配置进入验收。 |
| 大陆自有主机 HTTPS | CloudBase 通道达不到上述门槛时的部署备选。仍由项目提供证书、接入容量、限额和运维。 |
| `wx.cloud.callContainer`、云函数、对象存储 | 首版测量采用标准 HTTPS。云托管 SDK 当前安装的声明返回 `void` 或 Promise，缺少可供核心使用的 `RequestTask.abort()`；该路径经微信私有链路。云函数和静态存储也分别引入调用或缓存边界，做不到用同一条可复核的标准链路直接覆盖三项。后续若引入新适配，先拿到等价的实际字节、出口 IP 和中止证据。 |
| 第三方测速节点 | 已有报告供比较。公开节点清单及办公出口的 1,024 字节探测无法证明生产访问授权、正式域名可配或真机可达。太原、绥化的部分响应声明 10 MiB，昆山节点按请求大小返回，同济、南航探测缺少实际接收字节回执。上线与后续压测需要节点运营方明确许可，范围含可用域名、带宽、请求量与时段。 |

节点证据与托管通道的限制见调研及平台文档。 [既有测速调研](research.md) · [CloudBase 小程序访问](https://docs.cloudbase.net/run/develop/access/mini) · [CloudBase 资源和包体限制](https://docs.cloudbase.net/run/limitation)

基线为 `9853eea`，测速和网络详情页面仍是骨架，五项 OpenSpec 严格校验已通过。协调者在主工作树验证了 DevTools 登录、服务端口及恢复后的 `wv doctor --runtime`、`wv ide doctor`。记录的 IDE 是 2.02.2609250，实际基础库 3.18.1，入口是 `pages/index/index`。初次 automator 3 秒超时已排除为当前阻塞。私有配置曾为 `urlCheck=false`；仓库当前 AppID 的 `cloud env list` 返回 `ret=-601059`（测试号不能使用云服务）。仍缺正式 AppID 下开启域名校验的 iOS 和 Android 证据，以及实际部署和计费配置。

本文件给出实施选择。合并后先同步 [设计](design.md)、[提案](proposal.md) 和 [任务](tasks.md) 中从第三方先行改为自持服务的描述，再认领实施。行为和验收仍以 [测速规格](specs/network-speed-test/spec.md) 与 [当前网络规格](../add-mini-program-experience/specs/network-information/spec.md) 为准。

## HTTP v1 协议

HTTPS 入口示例为 `https://measure.<项目备案域名>`，使用默认端口，URL 省略 `:443`。以下路径与方法固定。每次请求加 `rid=<轮次标识>&seq=<序号>`（`/ip` 用独立查询标识）。`rid` 限 1–64 位 ASCII 字母、数字、横线或下划线，`seq` 为 1–7 的整数（独立 IP 查询用 1）。服务仅将短标识用于关联排查和防缓存，限额按网关及源站配置执行。请求加 `Cache-Control: no-store`，响应统一 `Cache-Control: no-store, no-transform`。关闭入口缓存、压缩、重定向和吞吐路由的响应/请求缓冲（以实际端到端行为复核）。请求和吞吐响应的 `Content-Encoding` 仅允许缺省或 `identity`。

| 请求 | 成功响应 | 服务约束 |
| --- | --- | --- |
| `GET /v1/ping` | `200` 与 JSON `{"version":1,"kind":"ping"}` | 固定小响应，无数据库访问。 |
| `GET /v1/download?n=N` | `200`、`application/octet-stream`、`Content-Length: N` 及恰好 N 字节 | N 为 64 KiB 的整数倍，范围 64 KiB–8 MiB。进程启动时准备不可压缩的数据池，服务分块写出并处理背压和连接关闭。 |
| `POST /v1/upload?n=N` | `200` 与 JSON `{"version":1,"receivedBytes":N}` | 原始 `application/octet-stream` 请求体。N 为 32 KiB 的整数倍，范围 32 KiB–4 MiB。先校验参数及已有的 Content-Length，再逐块累计实际字节并丢弃负载。只在完整读到结束且字节数与 N 相符时确认。 |
| `GET /v1/ip` | `200` 与 JSON `{"version":1,"ip":"<IPv4 或 IPv6>"}`，无法确认时 `ip` 为 `null` | 只返回该 HTTPS 请求在受控边界观测到的一个地址。直连取 socket 对端，代理接入只采纳经确认会覆盖外来值且来源可信的代理字段。拒绝伪造头、代理自身地址和非公网地址。IPv4 映射地址按 IPv4 归一化。 |

参数和媒体类型不符返回 `400` 或 `415`，上限超出返回 `413`，方法错误 `405`，限额 `429`，服务过载或停用 `503`。错误响应短小。上传越界、断开或读超时及时销毁流，无成功回执。受管代理滞留的流由源站的请求时限和容量上限兜底。应用层处理时限从收到请求头开始，吞吐路由最多 10 秒，`ping` 和 `ip` 最多 2 秒。限频在网关对路由和共享出口设阈值，在源站限制同时吞吐请求和单位时间授予的字节总量；多副本部署时以网关总限额及最大实例数约束总量，按实际预算配置，校验 NAT 共用出口的正常体验。保留停用测量路由的开关和费用告警，关闭可绕过生产网关限频的入口。匿名游客可调用，客户端包里无共享密钥。日志仅保留必要的阶段、时间、状态码、计数字节及受限的关联标识。核查网关访问日志和限频所需 IP 的处理方式。两类 IP 不写入成绩、排行、历史、社区或常规分析事件。 [CloudBase 自定义域名及来源 IP](https://docs.cloudbase.net/service/custom-domain) · [HTTP 网关限频](https://docs.cloudbase.net/service/rate-limit)

## AppService 接入与可派发实现

下列路径为实施任务的文件边界，当前提交仅包含本决策。测试文件可随对应模块放置。应用合成层在 `src/app.vue` 的同步 setup 阶段接入应用生命周期，页面只读取状态并提交操作。平台层使用具体配置实现核心公开的接口，核心不依赖 `wx`、云 SDK 或页面。

| 工位 | 文件与公开 API | 交付条件 |
| --- | --- | --- |
| 服务和本地 HTTP 替身 | `services/speed-test/server.mjs` 暴露 `createMeasurementServer(options)`，`main.mjs` 启动，`Dockerfile` 使用同一程序。 | Node HTTP 实现四个端点，回环测试用临时端口。测试可用注入选项限速、延迟、截断或返回错误，生产入口无这些开关。使用 Node 内置测试运行器执行服务协议用例，部署镜像后复跑同一黑盒集。 |
| 测量核心 | `src/features/speed-test/{index,contracts,measurement,session}.ts`。公开 `createSpeedTest(deps)`、`start()`、`cancel()`、只读状态与 `subscribe(listener)`，以及 `SpeedTestResult`。 | 依赖注入计时、定时器、连接快照与事件、通道工厂及成功下游回调。状态至少包含轮次、阶段、该阶段可用读数、已完成指标和终态原因。成功成绩包含记录 ID、下载和上传原始 Mbps、延迟原始 ms、完成时间戳及开始时网络类型。每轮只发送一次成功回调，历史接入自行处理保存失败。纯逻辑用受控时钟和请求句柄验证。 |
| 微信传输与装配 | `src/platform/wechat/request.ts` 包装原生 `wx.request`，`src/platform/speed-test/{http,config}.ts` 实现协议并按构建环境注入 `{id, origin}`。 | `openChannel(config)` 返回 `{id, ping(context), download(bytes, context), upload(bytes, context)}`。各操作同步返回 `{promise, abort()}`，成功分别返回 `{elapsedMs}` 和 `{elapsedMs, bytes}`。适配保证 promise 只结算一次，`abort()` 幂等。context 传入 `roundId`、`seq`、`timeoutMs`。统一失败的类别为 `timeout`、`aborted`、`network`、`http`、`protocol` 及 `unconfigured`，供核心映射用户提示。发布构建绑定明确配置并检查域名存在。环境缺失时阻止测量并给出可重试的服务不可用状态，开发替身只在显式开发装配中注入。 |
| 网络信息与页面接入 | `src/platform/wechat/network.ts` 暴露 `readConnection()`、`subscribeConnection(listener)`、`readWifiSignal()`、`readLocalIp()`；`src/platform/speed-test/http.ts` 暴露同配置的 `lookupPublicIp()`。 `src/features/network-info/index.ts` 持有摘要和详情状态，供 `src/pages/index/index.vue`、`src/pages/network-info/index.vue` 读取。 | 按下节接入字段。两个功能消费同一个应用级连接监视器。状态、速率单位及页面接入可用替身实现，等正式配置后再验证微信宿主和网关。 |

请求采用回调式 `wx.request` 保留原生任务句柄，关闭缓存和 chunk 事件，启用基础库 3.2.2 起提供的 `redirect:'manual'`，发布前验证目标真机的拦截及回调语义。吞吐下载以 `responseType:'arraybuffer'` 得到完整数据，仅在状态、媒体类型、长度和编码均匹配后取 `byteLength`。在可用的 `onHeadersReceived` 上发现重定向或不合规的下载长度/编码即中止，同时兜住终态校验。上传把精确长度的 ArrayBuffer 作为 `data`，指定 `application/octet-stream`，服务从真实请求体计数。微信接口参数表列出 ArrayBuffer，官方数据转换说明仍以字符串为主，iOS、Android 的包体与回执需用包含 `0x00`、`0x80`、`0xff` 的样本和服务侧长度及摘要核实。若目标宿主不保留原始字节，先通过项目授权更新适配契约，再验证 `wx.uploadFile` 的 multipart 通道和对应合法域名；上传仍以服务确认的文件字段实际字节数为准。所有 HTTP 状态由适配解析，微信 success 回调可能带 4xx/5xx。 [微信 wx.request](https://developers.weixin.qq.com/miniprogram/dev/api/network/request/wx.request.html) · [微信 RequestTask.abort](https://developers.weixin.qq.com/miniprogram/dev/api/network/request/RequestTask.abort.html)

### 时序、计算和用量

1. 点击开始时记下 30 秒截止点，建立轮次并锁定通道。最多给开始网络快照 1 秒。明确离线即返回检查网络，读不到类型时用未知及保守档。禁止隐式重试、同轮换节点、后台预热和自动发起测量。进行中重复开始沿用同一轮，页内切页不影响应用级轮次。
2. 顺序发三次 `ping`，单次最多 2 秒。记录调用开始到完整成功回调抵达的时间，取三次的中位数。首次请求的可能冷连接开销进入样本，延迟以 HTTP 往返为含义。协议或请求失败按规格终止。
3. 顺序完成下载探针和正式样本，再顺序完成上传探针和正式样本。探针分别为 64 KiB 和 32 KiB，最多 3 秒。正式样本最多 8 秒，取 `probeBytes × 1250 ÷ probeElapsedMs` 后向下对齐到协议步长，最小为探针大小，最大由下表限定。各请求的超时时间取阶段上限和本轮剩余时间较小值，剩余时间到期直接结束。上传使用独立无身份的合成载荷，准备时间计入整轮期限，单个样本从调用时开始计时。AppService 中同一时刻最多一个测量请求，应用侧只持有当前样本的负载缓冲，不进入响应式状态。完成后立即释放引用。
4. 每个有效样本完成后公布本阶段暂时读数。阶段最终以所有本阶段有效样本的 `sum(bytes) × 8 / sum(elapsedMs) / 1000` 计算，单位为十进制 Mbps。上传计确认字节，下载计有效响应体。阶段切换后上一项才进入已完成指标区。正式样本失败时结束本轮；探针完成可更新仪表，但无法独立生成成功结果。延迟允许零，吞吐需要大于零的有限耗时、有限速率和实际字节。显示时才做除以 8 的 MB/s 换算和舍入。称为设备到当轮服务的平均速率，短样本、代理、设备和连接开销都会影响高速结果。
5. AppService 用注入的 `Date.now()` 和宿主定时器计时，结果日历时间与测量耗时分开取值。发生时间回拨或吞吐耗时为零时判本轮计时失败，不把不可测耗时补成 1 ms。有全轮截止定时器和每次回调、发起前的截止检查，绝不在调度延迟过了截止后提交成功。用户取消、检测到断网或切网、App 隐藏、超时或失败时，先封存轮次和原因，再清计时、解绑该轮监听、`abort()` 活动请求并收敛 promise，晚到回调以轮次及请求代号过滤。换页使用页面生命周期，后台中断使用应用生命周期。对宿主首次引入的运行时能力按项目规则先做真实 IDE 探测。

| 开始时的连接 | 下载数据上限（探针 + 正式） | 上传数据上限（探针 + 正式） | 本轮吞吐负载合计 |
| --- | ---: | ---: | ---: |
| 已识别 Wi-Fi | 64 KiB + 8 MiB | 32 KiB + 4 MiB | 12.09375 MiB |
| 蜂窝或未知 | 64 KiB + 2 MiB | 32 KiB + 1 MiB | 3.09375 MiB |

成功轮次共七次请求（三次延迟、两次下载、两次上传）。表中是吞吐负载上限，实际网络流量还包含轻量请求体积、TLS、HTTP 及链路重传。中止时已在途的尾量单独观测。配置是首轮真机校准的初值，需用受控高速与慢速路径验证覆盖范围、内存和预算后再作为发布值。页面启动测量时取消正在进行的 `/ip` 查询，在本轮结束后继续该字段的待完成刷新，避免本模块并发影响计量。

## 当前网络字段

| 字段 | AppService 读取与回退 |
| --- | --- |
| 网络类型 | `wx.getNetworkType` 读取初值，`wx.onNetworkStatusChange` 获取变化。映射 `wifi`、`2g`、`3g`、`4g`、`5g`。`none` 或明确 `isConnected:false` 为离线；未知枚举或读取失败为未知。测速只将开始时的类型写入成绩。 |
| Wi-Fi 强度 | Wi-Fi 时调用 `wx.startWifi` 后用 `wx.getConnectedWifi({partialInfo:false})`。使用 `wx.getDeviceInfo().platform` 区分 Android 的 0–100 与 iOS 的 0–1，后者乘以 100。有效范围内的零可显示，缺字段、系统限制、失败或未知平台显示暂不可用。仅从可用完整 Wi-Fi 信息保留短暂的连接变化线索。 |
| 蜂窝强度 | 连接类型已识别为蜂窝时尝试 `wx.getNetworkType().signalStrength`，只接受真机证实有效且有限的负 dBm 读数。未返回、默认零值、系统占位值及未知平台映射显示暂不可用。按真机证据补齐各平台的占位值判断；信号不用于推断制式或吞吐。 |
| 公网出口 IP | 从配置的测速服务 `/v1/ip` 读取，经协议校验后用于本人查看。无有效可信源地址、未部署或请求失败时暂不可用，可独立重试。 |
| 局域网 IP | 仅在详情按需调用 `wx.getLocalIPAddress().localip`，对 API 缺失、失败和无有效地址提供暂不可用。保留有效完整 IPv4/IPv6 地址，复制时通过 `wx.setClipboardData` 独立提交并反馈实际字段。 |

网络字段的宿主值和支持范围见微信文档。 [wx.getNetworkType](https://developers.weixin.qq.com/miniprogram/dev/api/device/network/wx.getNetworkType.html) · [网络变化事件](https://developers.weixin.qq.com/miniprogram/dev/api/device/network/wx.onNetworkStatusChange.html) · [WifiInfo](https://developers.weixin.qq.com/miniprogram/dev/api/device/wifi/WifiInfo.html) · [wx.getLocalIPAddress](https://developers.weixin.qq.com/miniprogram/dev/api/device/network/wx.getLocalIPAddress.html)

监听在应用侧注册一次。收到宿主网络变化事件立即增加连接代号，清理实时字段并中断活动测速。在可获取完整 Wi-Fi 信息且已验证能发出连接事件的设备，可用 `wx.onWifiConnected` 及瞬时 BSSID 辨别同为 Wi-Fi 的切换，BSSID 不落盘或上报。宿主没有报告、又无法取得连接特征的同类型切换需要记录为覆盖限制。应用回到前台、进入详情或手动刷新时读取新快照。刷新用独立查询代号保护各字段的读取中、可用、暂不可用状态，旧代号回调无效。Wi-Fi API 的系统权限拒绝不影响测速或其他字段。蜂窝、Wi-Fi、IPv4 与 IPv6 分别以真机证据核对，页面可独立复制完整地址。

## 验证和恢复条件

| 责任 | 验收用例与证据 |
| --- | --- |
| 服务实现可立即派发 | 对本地回环和部署入口复用一套契约用例。验证三个测速端点、IP v4/v6/null、非法大小和媒体类型、上传截断/多发/断流、下载长度偏差、限额响应、防缓存和压缩配置。上传固定向量比对长度及摘要。测试伪造代理头无效，验证服务能释放连接并停止持续向已取消请求写数据。 |
| 核心和 AppService 适配可立即派发 | 用假时钟、网络事件和可取消替身验证请求顺序、大小、30 秒截止及单飞。以 100 ms 的 64 KiB 下载探针为例，正式请求应为 768 KiB。另用极慢和极快探针验证最小值与各档上限。延迟 `[62,0,25]` 得到 `25 ms`；`65536 B / 100 ms` 与 `131072 B / 300 ms` 合并得到 `3.93216 Mbps`；`32768 B / 100 ms` 得到 `2.62144 Mbps`、显示换算为 `0.32768 MB/s` 再舍入。速率测试以数值容差断言，原始精度保留至展示环节。覆盖超时边界、无效计数、HTTP 成功回调中的非 200、用户取消与成功竞争、旧轮回调、网络/后台中断、前台切页、字段独立失败和历史提交只一次。 |
| **P0 项目所有者，恢复正式微信身份** | 提供有权限的正式小程序 AppID、开发者/体验成员和开通的开发或验收云环境。由有权限者绑定 AppID 与环境，记录测量环境、所在地域和服务版本。检查用户隐私保护指引对实际处理的网络信息及所用接口的声明。 |
| **P0 部署负责人，恢复受控网络入口** | 提供项目自有已备案子域名、DNS 控制权和受信任 CA 的完整 HTTPS 证书链，支持 TLS 1.2 及以上。先部署独立验收配置，指定大陆区域、服务名、访问路由、证书、来源 IP 的可信转发、隔离默认直达入口、限频和账单预算。网关关闭吞吐缓存、压缩和变换，核实目标账号的入向上限、下载完整体大小及无重定向。预留就绪副本并记录冷启动样本，真实入口把区域和版本写入验收记录。 [CloudBase 自定义域名](https://docs.cloudbase.net/run/deploy/networking/custom-domains) |
| **P0 微信管理员，恢复域名校验** | 在小程序后台「开发 → 开发设置 → 服务器域名」添加该环境完整 HTTPS origin 到 **request 合法域名**。URL 和配置均省略默认 443 端口，走 `wx.request` 的 v1 通道。DevTools 取消跳过域名、TLS 和证书校验，检查私有配置实际生效为 `urlCheck=true`，重新编译。用正式 AppID 的体验版在真机关闭调试模式验收。IDE 流程复验使用已登录且已打开服务端口的实际基础库与 renderer。 |
| **P0 真机验收，发布前签收** | iOS、Android 各在 Wi-Fi 和蜂窝跑完整真测、下载取消、上传取消、受控慢服务/超时、Wi-Fi 与蜂窝切换、断网、切后台、重试与前台返回。对照 AppService 时间与实际发送/接收计数、受控入口/SNI/路由、服务侧字节与关流时间，记录设备/系统/微信/实际基础库、网络制式与运营商、服务版本、每阶段用量及耗时。取消试验用限速入口保证实际有数据在途，确认 AppService 即时结束、该轮无后续请求、连续两个 1 秒观测窗口不再增长，服务侧流退出，并记录已在途尾量及采样精度。校验慢速和高速档的测量误差与成功率，记录预算内的实际流量，单轮成功须在 30 秒内。测量结果、最大负载和样本策略变化需一起留档，以便复查速率差异。对 IPv4/IPv6、代理伪造、Wi-Fi 权限拒绝、蜂窝信号占位值和完整 IP 复制分别留证。 |
| **P1 扩充覆盖** | 按电信、联通、移动、广电和实际接入地区补样本，记录未覆盖组合。若网关在硬性契约上失败，采用同镜像的项目自有部署，完整复测。迁移用同一域名和同版本协议最简单；必须换域名时先完成名单和真机验证，再切新轮配置，并在发布版本兼容和回退窗口内保留旧入口。 |

核心、HTTP 服务和本地契约可以独立合入验证。正式环境的域名校验、双向字节、取消后流量、网络字段和时限在真机有签收记录前保持待验收。
