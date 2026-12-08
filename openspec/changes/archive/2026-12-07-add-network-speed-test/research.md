---
artifact: spike-summary
version: "1.0"
created: 2026-11-28
status: completed
---

# 中国大陆免费测速节点调研

> 历史调研记录（2026-11-28）。旧清单、出口自查、优先分组与原型建议保留为当时的验证环境，不是 Hub 接入步骤或上线许可。当前客户端只从 Hub 获取候选，不启用或回退到测速 UAPI；网络详情独立行为不变。实际接线与发布门槛见[现行传输裁决](transport-decision.md)。

## Overview

**建议先验证 `speedtest.cn-CN-ID` 的节点直连方案。** 本次从 GitHub 的大陆清单确认了 15 个省级地区的节点记录。小流量探测验证了太原联通、绥化广电和昆山教育网的双向传输及上传字节回执。微信小程序真机和电信、移动线路的完成率仍需验证。

| 项目     | 内容                                                                                                                                     |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| 调研问题 | 在免费、不自建测速服务的前提下，微信小程序可使用哪些中国大陆已有节点完成延迟、下载和上传测试，如何尽可能覆盖电信、联通、移动和广电用户？ |
| 调研范围 | 中国大陆 31 个省级地区。优先检索 GitHub 项目，并核对已托管的节点。                                                                       |
| 调研时间 | 2026-11-28，当日完成资料核对和单一网络出口探测。                                                                                         |

## Background

[测速规格](specs/network-speed-test/spec.md)定义了同一轮使用同一测速服务，整轮在 30 秒内完成，下载按有效数据计算，上传按服务确认收到的有效数据计算。报告为[测速技术设计](design.md)提供历史可行性证据。结果表示用户设备到当轮节点的连接表现。

## Approach

1. 检索 GitHub 上的大陆节点清单、测速脚本和已有高校站点的客户端实现，核对请求入口及其用途。
2. 固定 `speedtest.cn-CN-ID` 的提交快照，按节点 ID 统计地区、运营商和协议。对延迟、下载、上传三个 URL 均为 HTTPS 的记录探测 `/hello`，保留系统 TLS 证书校验。
3. 对连通的节点发起小流量下载和上传请求，检查下载是否返回二进制数据，以及上传响应是否确认收到的字节数。另核对同济和南航的 LibreSpeed 站点。探测从同一个网络出口执行，验证范围是 HTTP 接口行为。

## Findings

### GitHub 候选

| 项目                                                                                                                                         | 可用于开发的内容                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [spiritLHLS/speedtest.cn-CN-ID](https://github.com/spiritLHLS/speedtest.cn-CN-ID) 与 [ecsspeed](https://github.com/spiritLHLS/ecsspeed)      | 前者汇总节点及 `pingUrl`、`downloadUrl`、`uploadUrl`，后者展示如何选点和发起测试。小程序可以读取经过验证的节点配置。 |
| [Gaimoydev/better-speedtest](https://github.com/Gaimoydev/better-speedtest)                                                                  | 提供另一套按省份和运营商查找大陆节点的命令行实现。该节点源的微信可达性和双向传输仍待验证，可用于补查电信、移动点位。 |
| [hayschan/decky-speed-test-China](https://github.com/hayschan/decky-speed-test-China) 与 [soundadam/pace](https://github.com/soundadam/pace) | 提供高校 LibreSpeed 节点和请求方式。可作为跨网连通性对照。                                                           |

### 大陆节点快照

2026-11-28 的 `CN.csv` 有 **57 个节点 ID，分布在 15 个省级地区**。其中 **35 个节点的三个测速地址均为 HTTPS，分布在 13 个省级地区**。这 35 条地址使用 `8080`、`51090` 或 `8088` 端口。表中的地区数表示节点位置，实际用户覆盖需从对应接入网络测量。 [固定版本的大陆节点清单](https://github.com/spiritLHLS/speedtest.cn-CN-ID/blob/586b267086f420855ea31f429c685b01292fed0c/CN.csv)

| 清单运营商标签 | 节点 ID | 三个地址均为 HTTPS | 本次三项请求均成功 |
| -------------- | ------: | -----------------: | -----------------: |
| 电信           |      19 |                 11 |                  0 |
| 联通           |      20 |                 11 |                  1 |
| 移动           |      11 |                  8 |                  0 |
| 广电、重庆广电 |       4 |                  3 |                  2 |
| 华数           |       2 |                  1 |                  0 |
| 教育网         |       1 |                  1 |                  1 |
| 合计           |      57 |                 35 |                  4 |

35 个 HTTPS 节点中，4 个 `/hello` 返回成功且通过后续双向检查。其余 31 个在当前出口遇到 TLS 握手错误，含 1 个证书已过期的节点。电信、移动以及重庆广电候选需要在目标网络重新探测。

### 已验证的请求契约

使用同一行的 HTTPS 基址执行 `GET /hello`、`GET /download?size=1024` 和 `POST /upload`。小流量探测从下载响应读取 1,024 字节，并上传 1,024 字节的二进制数据。表中下载长度为响应声明值。 [请求地址来源](https://github.com/spiritLHLS/speedtest.cn-CN-ID/blob/586b267086f420855ea31f429c685b01292fed0c/CN.csv)

| 节点                | HTTPS 基址                                       | 下载响应声明长度 | 上传回执           |
| ------------------- | ------------------------------------------------ | ---------------: | ------------------ |
| 太原联通 `415123`   | `https://node-218-26-162-114.speedtest.cn:51090` |           10 MiB | `upload size:1024` |
| 绥化广电 `429787`   | `https://node-111-42-93-106.speedtest.cn:51090`  |           10 MiB | `upload size:1024` |
| 绥化广电 `429788`   | `https://node-111-42-93-105.speedtest.cn:51090`  |           10 MiB | `upload size:1024` |
| 昆山教育网 `412835` | `https://speedtest.dukekunshan.edu.cn:8080`      |       1,024 字节 | `size=1024`        |

昆山节点在两种请求大小下按 `size` 返回数据。太原和绥化在小样本请求下仍声明 10 MiB。开发时需要按节点验证响应长度和取消行为，再确定蜂窝流量预算。三个返回值也应分别检验，避免把 HTTP 成功状态或文本响应计作吞吐数据。

[同济测速站](https://dev.tongji.edu.cn/speedtest/)和[南航测速站](https://speed.nuaa.edu.cn/)在小流量探测中都返回了二进制下载数据，并接受了上传请求。两站的上传响应均为空，适合对照连通性。当前产品验收要求上传由服务确认字节数。中科大站点会要求浏览器先完成计算验证，南大公网入口在本次探测中返回了浏览器验证页面。 [中科大测速站服务说明](https://test.ustc.edu.cn/) · [南京大学测速文档](https://doc.nju.edu.cn/books/07cdf/page/07e1c)

## Recommendation

先用太原联通、绥化广电和昆山教育网完成原型。小程序直连已验证的节点，测速模块通过适配层发起三种请求并解析回执。优先用昆山节点检查可控数据量，在太原和绥化验证固定大响应时的流量与取消行为。

节点池扩大后，优先探测本省同运营商节点，再尝试本省跨网及邻省节点。根据轻量 HTTPS 探测结果选择健康节点，正式测量开始后锁定同一节点。微信正式环境使用 HTTPS，并按实际域名和端口配置对应网络 API 的合法域名。原型验收时开启合法域名和 TLS 校验。 [微信小程序网络要求](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html)

## Artifacts

| 材料                                                                                                                             | 用途                                                           |
| -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| [2026-11-28 固定节点快照](https://github.com/spiritLHLS/speedtest.cn-CN-ID/blob/586b267086f420855ea31f429c685b01292fed0c/CN.csv) | 复核报告的数量、运营商标签和 URL，避免随每日更新改变统计依据。 |
| [ecsspeed 测速脚本](https://github.com/spiritLHLS/ecsspeed/tree/main/script)                                                     | 对照已有客户端的延迟探测、节点选择和 HTTP 测速流程。           |
| [测速规格](specs/network-speed-test/spec.md)                                                                                     | 提供行为定义和验收入口。                                       |

## Open Questions

- 当前候选的完整域名和端口能否加入项目的微信合法域名，并通过 iOS 和 Android 正式环境请求？
- 在电信、联通、移动和广电真机网络上，各地的整轮完成率与省内、同网命中率分别是多少？广电 5G 和地方广电家宽分别记录。
- 各节点在限时和取消时实际传输多少字节？固定大响应能否在符合 30 秒要求和流量预算的前提下完成？

## Follow-up Items

| 时机           | 开发验证                                                                                                   | 记录                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 原型接入前     | 校验节点域名、端口和证书，确认微信后台可配置，使用 iOS 和 Android 真机完成一次延迟、下载和上传。           | 节点 ID、设备和微信版本、网络类型、每阶段结果。                |
| 扩充点位时     | 优先补测电信和移动。按省份、用户运营商和接入方式逐步补齐样本，分别计算整轮完成率、省内命中率和同网命中率。 | 测试次数、成功次数、实际节点城市和运营商、失败阶段、未测组合。 |
| 提交开发设计前 | 用真机确认上传字节回执、下载流量、取消后传输停止、网络切换和 30 秒超时，再根据结果同步 OpenSpec 交付材料。 | 实际流量、耗时、回执样本、可用域名与端口清单。                 |

## 附录｜2026-11-28 第三方公开准入证据复核

本次只核对公开资料，沿用上文 35 组全 HTTPS、办公出口 4 条双向的记录。按[传输裁决](transport-decision.md)，昆山 `412835` 是唯一已观察到按请求大小返回的候选。太原和绥化三条的固定 10 MiB 声明超出两档下载预算，当前不启用。正式节点名单为空，尚无真机证据。上线判定以传输裁决及下列准入证据为准。

### 昆山教育网 `412835`

- **已验证｜清单用途。** 固定 CSV 将 `speedtest.dukekunshan.edu.cn:8080` 标为江苏苏州、教育网、`云测节点-CN-1`，列出三个测速端点。结合上文已有下载与上传回执，可确认该入口的测速用途。清单发布者说明链接来自网络收集，仓库用于学习，声明中限制商业使用。仓库的 MIT 文件授予软件及随附文档的使用权，第三方节点的使用权限仍由服务运营者决定。 [固定 CSV 第 6 行](https://github.com/spiritLHLS/speedtest.cn-CN-ID/blob/586b267086f420855ea31f429c685b01292fed0c/CN.csv#L6) · [同版本声明](https://github.com/spiritLHLS/speedtest.cn-CN-ID/blob/586b267086f420855ea31f429c685b01292fed0c/README.md#L56-L76) · [同版本 MIT 文件](https://github.com/spiritLHLS/speedtest.cn-CN-ID/blob/586b267086f420855ea31f429c685b01292fed0c/LICENSE)
- **已验证｜公开联系途径。** 昆山杜克大学 IT Service Desk 公布了 `service-desk@dukekunshan.edu.cn` 和 `0512-3665-7100`，可请其转接节点实际维护人。校方学生 FAQ 推荐通过 `speedtest.net` 自测网速，未指明该入口。测速网官网提供微信小程序集成 SDK 的商务咨询 `bd@speedtest.cn`，可用于确认 `412835` 是否使用其服务以及谁有权批准直接调用。 [校方 IT 支持](https://it.dukekunshan.edu.cn/information-technology-3/) · [校方学生 FAQ](https://news.dukekunshan.edu.cn/faqs-online-course-information-for-students/) · [测速网 SDK](https://b.speedtest.cn/speedtest-sdk/)
- **待外部确认｜用途范围和授权。** 公开资料未确认该 origin 的实际维护主体、服务对象、与测速网的合作范围、对第三方小程序直接使用三个原始端点的许可或可接受额度。SDK 的公开集成说明适用于其 SDK 方案。`412835` 保留为优先核实的候选。

### 旧测速方案调研：UAPI 出口自查（不适用 Hub 模式）

- **已验证｜标准数据源。** `GET https://uapis.cn/api/v1/network/myip` 文档说明接口返回调用方这一跳所见的公网 IP 和归属，标准查询省略 `source`，示例含 `ip`、`region`、`isp`、`asn`。标准字段足以接入既定归一化规则，具体用户出口的字段完整度、时延和响应大小仍需验收。`source=commercial` 为另一数据源，与购买「标准包」无关。 [接口文档](https://uapis.cn/docs/api-reference/get-network-myip)
- **已验证｜匿名政策与额度口径。** 接口文档示例可匿名调用，标示标准自查 1 积分/次。FAQ Q1–Q5、Q13 和 Q40 给出访客按公网出口 IP 共享每月 1,500 积分、默认 4 QPS，触发速率或月额度时可返回 429，并明确不建议生产使用访客额度。如按 1 积分计，同一出口完全用于此接口也仅约 1,500 次/月，实际还会与其他调用及当前网络页刷新共享。官方定价页和定价 Markdown 又将同一端点列为无 Key、0 积分的免费层。公开文档的计费口径不一致，公平使用政策同时说明限速可动态调整。当前无法据此承诺免费次数、并发或生产容量。 [接口文档](https://uapis.cn/docs/api-reference/get-network-myip) · [FAQ](https://uapis.cn/docs/api-reference/faq) · [定价页](https://uapis.cn/pricing) · [定价 Markdown](https://uapis.cn/pricing.md) · [公平使用政策](https://uapis.cn/docs/getting-started/fair-use-and-rate-limiting)
- **已验证｜标准资源包与接入限制。** 官网列出标准包 ¥24.9、100,000 积分，一次预付，FAQ 给出的标准包默认速率为 20 QPS。账户额度通过 API Key 使用。FAQ Q22–Q24 要求浏览器跨域调用 `/api/v1/*` 携带 Key，并建议通过后端保存 Key。该浏览器规则能否影响微信 AppService 请求，仍需服务商确认并在真机验证。标准包本身无法解决本项目设备直连、包内无密钥、以设备出网 IP 自查的条件。后端代查时，自查结果对应后端出网。 [定价页](https://uapis.cn/pricing) · [FAQ](https://uapis.cn/docs/api-reference/faq)
- **待外部确认｜生产直连。** UAPI 条款允许在产品中使用数据并要求合理标注来源，限制再包装转售。其隐私政策说明访问日志可能含 IP 等信息。现有说明欠缺正式小程序不带 Key 的直连政策、此端点当前扣费和适用限速，以及共享出口下可支持的调用量。出口自查保持关闭。获准后才启用单一供应商，每轮最多一次、1.2 秒、4 KiB、无自动重试。失败时归属保持未知，由启用清单中的节点接受实际设备探测。 [隐私政策和用户协议](https://uapis.cn/docs/getting-started/privacy-policy) · [UAPI 联系途径](https://uapis.cn/contact)

### 其他公开候选

本次未找到同时公开允许计划场景、提供等价服务端实收上传字节回执并符合现有直连协议的备选。

- **测速网 SDK** 明示支持微信小程序集成。公开资料未说明能否使用各档预算下的自定义样本，也未提供原始载荷实收字节的回执契约。可与 `412835` 授权一并核实。 [测速网 SDK](https://b.speedtest.cn/speedtest-sdk/)
- **Cloudflare Speedtest** 发布了可嵌入的测速引擎，公开契约依赖浏览器 `PerformanceResourceTiming` 和请求样本大小，未约定每个上传样本的服务端实收字节回执。 [Cloudflare 集成说明](https://blog.cloudflare.com/aim-database-for-internet-quality/) · [官方实现文档](https://github.com/cloudflare/speedtest/blob/main/README.md)
- **M-Lab NDT7** 允许第三方集成，规范定义了应用层字节计数。计量通过 TLS WebSocket 的可选测量消息传递，且平台要求公开测量数据并在测试前取得知情同意。当前 `wx.request` HTTPS 请求与逐样本回执契约无法直接接入。 [M-Lab 开发者指引](https://www.measurementlab.net/develop/) · [NDT7 协议](https://github.com/m-lab/ndt-server/blob/master/spec/ndt7-protocol.md#measurement-message)
- **speedtest.doctor** 公开说明其浏览器引擎可请求指定长度的下载，上传接口报告吞吐量。公开说明未给出独立微信小程序直接使用引擎的许可或其上传实收字节回执。 [运营方接口文档](https://speedtest.doctor/docs/)

### 当时拟定的外部确认与最小验收顺序（历史）

1. **先取得节点运营方的一次合并答复。** 通过校方 IT 确认 `412835` 的维护人与审批方，需要平台批准时转测速网商务。一次问清该 origin 和三条路径是否允许 Precision Speed 微信体验版小流量联调及用户主动触发的正式测速。提供单轮 30 秒的范围及 Wi-Fi 12.09375 MiB、蜂窝或未知 3.09375 MiB 的吞吐负载上限，确认允许的单请求/单轮流量、频率、并发和支持期限。请同时确认 `size=<N>` 是否按原始请求体实收字节计数及可提供的核对方式。若只能提供 SDK，可同次询问其同等回执和预算。未获明确许可时继续停用该入口。
2. **向 UAPI 合并核对匿名生产条件。** 请服务方确认正式小程序从设备直连标准自查时，微信请求来源是否可以匿名访问，有无无需包内 Key 的生产方式，以及实际扣费、共享出口限速和月额度。收到答复后按上线预估的共享出口峰值与月调用量核算，计入当前网络页刷新。获准联调时记录状态、耗时及 `X-Request-ID`、`RateLimit-Policy`、`RateLimit`、`UAPI-Credits-Charged` 等可用响应头，避免记录用户原始公网 IP。条件不符时维持未知归属降级，另找符合当轮直连约束的自查服务。
3. **同批完成微信验收。** 取得许可后由微信管理员核验正式 AppID 的 `wx.request` 合法域名（昆山含 `:8080`）、ICP 和 TLS。已有回环 HTTP 模拟器观察在 `redirect:'manual'` 下仍自动跟随 302。先用受控 HTTPS 入口在目标基础库、renderer 和体验版真机确认 302 不会触发跳转，再按传输裁决做首轮受限真测，记录精确字节回执、取消尾量及 30 秒预算。首轮仅是可行性证据。正式启用仍按传输裁决完成 iOS/Android、Wi-Fi/蜂窝和第二个不同地区或运营商组的节点验收，以实际设备探测结果选点。 [微信网络要求](https://developers.weixin.qq.com/miniprogram/dev/framework/ability/network.html) · [传输裁决与签收条件](transport-decision.md#真实验收与人工恢复)
