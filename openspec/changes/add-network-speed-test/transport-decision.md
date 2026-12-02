# Hub 选站与 AppService 测量契约

## 决策与证据

候选 API 的基线是 Hub `68ab7ae` 的 `dispatch-plan.md`、`design.md` 和 `specs/precision-speed-testing/spec.md`。候选 JSON 及错误契约沿用这一版；客户端传输裁决替代 Hub 设计中尚未经实测的文件上传/下载、客户端协议表和 32 MiB 建议。Hub 仅返回候选，不建测速点，不代理、不接收测速流量。

[历史小样本](research.md)中，昆山教育网 `412835` 的 `GET /hello` 可达，`GET /download?size=N` 在两种大小下返回请求的字节数，`POST /upload` 对原始二进制给出 `size=<N>`。太原和绥化同批试验的三条固定 10 MiB 响应超过两档下载预算；成功码、空上传回执及可达性均不证明吞吐合规。上述历史证据来自单一出口，仅支持制定可变长度试验方案；无运营方、合法域名或真机发布签收。原始协议不兼容的节点保持待验，不增协议分支、不兜底到固定大响应或未经证明的 Range。

## 候选 API 与两端共用用例

`GET /api/v1/apps/{app}/speed-test-candidates` 发往客户端注入的可信 HTTPS origin；应用键不是认证材料。GET 无请求体、Bearer、Cookie 或用户会话，不调用微信身份兑换；不发送 IP、身份和自报来源头，也不把候选响应或本地轮次信息转发给节点。按宿主粗粒度类型可传 `network_type=wifi|2g|3g|4g|5g|unknown`；Hub 也接受缺省和 `none`，客户端已知离线不发请求。Hub 接受可选布尔 `has_system_proxy`；客户端首版省略，不为它新增采集。`use_ip_hint` 缺省或 `false` 均是通用候选，只有告知用途并获得用户当轮选择才用 `true`；拒绝或不选择不影响开始。Hub 从可信来源推断，代理、不可用、未知或未授权时直接返回通用候选，不额外往返。

以下样例为合成数据，`.invalid` 地址只用于替身，不发真实请求。H3 的路由/OpenAPI/Bruno 与 C1 的消费测试按同一字段、空值、顺序和状态映射验收；动态 `snapshot_version`、ID、请求 ID 和错误 `message` 不做字面值绑定。响应为 JSON，含 `Cache-Control: no-store` 和 `x-request-id`；请求 ID 仅用于脱敏诊断。Hub 客户端请求上限 2 秒、响应 16 KiB（含错误体），受整轮剩余时间约束；这是客户端拒收边界，不改变 Hub DTO。客户端按头/宿主事件尽早拒收超额响应，并校验实际正文。

```json
{
  "snapshot_version": "fixture-v1",
  "candidates": [
    {
      "id": "speedtest-cn:fixture-a",
      "operator": "教育网",
      "province": "江苏",
      "city": "苏州",
      "ping_url": "https://a.example.invalid:8080/hello",
      "download_url": "https://a.example.invalid:8080/download",
      "upload_url": "https://a.example.invalid:8080/upload"
    },
    {
      "id": "speedtest-cn:fixture-b",
      "operator": "联通",
      "province": null,
      "city": null,
      "ping_url": "https://b.example.invalid/hello",
      "download_url": "https://b.example.invalid/download",
      "upload_url": "https://b.example.invalid/upload"
    }
  ]
}
```

| 输入和响应 | 客户端可观察结果 |
| --- | --- |
| 省略 `use_ip_hint` 或传 `false` → `200` 通用候选；明确同意后传 `true` → `200` 可信归属排序或通用降级 | 维持响应顺序，不接收用户归属字段。有 1 条也可测；最快有效探测胜出，同耗时按响应顺序。 |
| 应用未知、停用或能力未开 → `404` `{"code":"not_found","message":"接口或资源不存在","details":null}` | 测速暂不可用，可主动重试；不登录、不切换入口。 |
| 非法、未知或重复参数 → `422` `{"code":"invalid_input","message":"请求数据无效","details":null}` | 候选请求异常，可主动重试；不自动修改参数补发。客户端不发送这类参数，Hub 测试单独构造。 |
| 超配额 → `429`，示例 `Retry-After: 30`，`{"code":"too_many_requests","message":"请求过于频繁","details":null}` | 提示稍后重试；正整数秒有效时在该时间内不发新请求，届满仍须用户主动点按。头缺失或无效时保留通用稍后重试提示，不自动补发或预约。 |
| 无合格节点 → `503` `{"code":"service_unavailable","message":"服务暂不可用","details":null}` | 暂无可用节点及重试入口，不探测、不产生结果。 |
| 不匹配的状态/错误码、网络失败、超时、跳转、超额、非 JSON、无效 envelope 或所有候选不合规 | 不探测、不产生结果；提示对应连接/响应异常或暂无节点，允许主动重试，不恢复旧数据。 |

用状态和 `code` 判定已知错误，不展示服务器消息正文。`200` 必须有非空且不透明的 `snapshot_version` 和 1–3 条有序候选；七字段必有，无需协议字段。`id` 为非空不透明字符串；`operator`、`province`、`city` 各为非空字符串或 `null`，缺失标签时用其他可用节点信息或通用标签，不猜用户归属。畸形 envelope、重复 ID 或重复探测地址按坏响应拒收，不排序修复；单项字段或 URL 不合规可丢弃该项，不能拼补或打乱余项顺序。错误、空池、取消均不保留快照供下轮使用。

## 传输协议与流量

- Hub 候选三个字段各为绝对 HTTPS URL。同一候选先按规范化 scheme、DNS hostname 与有效端口校验同源，再按原始字符串拒绝空白、控制字符、反斜线、用户信息、片段、IP 字面量（含 IPv4 其他字面写法或 IPv6）、编码/点段路径别名与额外参数。首版 DTO 的地址为 `/hello`、`/download`、`/upload`，三者无 query；调用下载时只在已验证的 `download_url` 上追加一个 `size=N`，`N` 为档位内正十进制字节数。不上报、不接受由调用方指定的额外地址或参数。不用一条地址猜出另外两条，不靠客户端固定节点表授权。
- `GET /hello` 校验成功状态、协议认可的短正文及长度，拒绝登录页、错误页、跳转和超额。C1 受控接入只接受 `200` + `hello
` 的固定向量。该值沿用现有替身，不推断真实节点返回；真实节点不匹配时不准入，若需改变向量须先经真实证据与两端复核，不能放宽为「任意 2xx」。`GET /download?size=N` 用 `responseType:'arraybuffer'`，要求 `200`、`application/octet-stream`、未压缩、`Content-Length` 与真实 `byteLength` 均等于 N。请求前校验预算，头不合规就中止并在终态再次校验。
- `POST /upload` 使用 `application/octet-stream` 和长度 N 的原始合成 `ArrayBuffer`。批准的成功状态和完整精确 `size=<N>` 文本才确认实收，C1 受控接入只接受既有替身使用的 `201` + `size=<N>
`，其状态和结尾也不是生产证据。真实节点若不匹配保持待验，不能通过配置逐节点宽放或接受任意数字。用含 `0x00/0x80/0xff` 的本地向量验证字节不被编码。只由批准的真机和节点计量确认实际实收；不能用客户端已发送值、仅成功状态或探测成功代替。
- 候选与节点都用可取消 `wx.request`；关闭缓存、拒绝跳转。用 `redirect:'manual'` 及响应头/完成回调校验并 `RequestTask.abort()`。受控 HTTPS 重定向验收须核对目标未被命中，不能仅凭 API 参数或终态 `3xx` 认定无跳转。缓存命中、提前结束、错误正文及超额均不计入样本。首版不创建传输临时文件。

### 轮次与预算

1. 点按开始、订阅连接变化并建立 30 秒截止。连接确认最多 1 秒，已知离线结束；宿主无法识别类型但未报告离线时，以 `unknown` 和保守流量档继续。缺配置不发请求。候选请求结束且有效后才发节点请求。
2. 普通探测档为 `wifi`、`4g`、`5g`，保留最多前三条有效候选，单批并发及共享 1.2 秒。弱网探测档为 `2g`、`3g`、`unknown`，保留最多前两条，单批并发且共享至多 2 秒。每节点一次，等待有效响应或预算到期，按设备测得完整 HTTP 耗时、再按 Hub 原顺序取最优。不发第二批。探测响应每份最多 4 KiB；缓存与跳转均失败。展示选中节点的 HTTP 探测耗时并明确标为探测值，正式 HTTP 请求耗时另计，只有宿主取得有效传输 RTT 才单列 RTT。
3. 锁定节点后串行发三个正式 HTTP 延迟请求（各至多 2 秒），再测下载、上传，每方向先探针再发正式样本。探针最多 3 秒，方向阶段从第一个吞吐请求发起计最多 6 秒，单次截止取既有限值、方向剩余和全轮剩余的最短值。正式样本取 `max(1, floor(1250 / probeElapsedMs)) × 探针字节`，限制在本方向正式上限与剩余预算内，并按原字节步长选择合法样本。不足以发出则该项失败，不补发。保持原档位（不采用 Hub 设计的默认大预算）：

   | 起始连接 | 下载探针 + 正式 | 上传探针 + 正式 | 合计吞吐负载上限 |
   | --- | ---: | ---: | ---: |
   | Wi-Fi | 64 KiB + 8 MiB | 32 KiB + 4 MiB | 12.09375 MiB |
   | 蜂窝或未知 | 64 KiB + 2 MiB | 32 KiB + 1 MiB | 3.09375 MiB |

4. 下载/上传各以完整合规样本计算 `8 × sum(有效字节) / sum(耗时毫秒) / 1000`（Mbps）。三个正式 HTTP 样本取非负耗时的中位数；吞吐样本耗时必须为正，非有限值失败。用 `64 KiB / 100 ms` 验证随后下载选 768 KiB，用 `62,0,25 ms` 验证正式中位数 25 ms。耗尽方向字节预算且两有效样本计时合计小于 1 秒时标记受预算限制。坏样本不计数；已完成值和失败/无响应项独立标记，不填零或用别的节点补测。探测、正式延迟和上传回执每份最多 4 KiB，整轮至多 11 个请求（1 候选、3 探测、3 正式 HTTP、4 吞吐）。这些是应用负载预算，不包括 HTTP/TLS、重传和取消尾量。
5. 在取消、离线、宿主切网、退后台、测量失败或截止时封存轮次再解绑、清计时、中止所有在途句柄。`SpeedTestRequest<T> = {promise,abort}` 只结算一次且取消幂等。旧回调既不能更新读数、写业务，也不能发新请求。前台换页继续当前轮；主动重试重新查连接和候选。

## 核心接口与可用替身

保留 `createSpeedTest(deps)` 及 `start/cancel/onAppHide/getState/subscribe` 的轮次边界。注入连接读取/订阅、时钟、可取消候选请求和节点传输；退休 Hub 模式装配中的 `lookupEgress/readCandidates` 旧来源，复用二进制请求、字节确认和取消。页面展示已完成、占位、失败、无响应和受预算限制的项。Hub 当次结果不入持久历史和成绩资格接口；既有 `nodeId/methodId` 定义、历史、公开与资格按[既有成绩契约](../add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算)保留。Hub `id` 是不透明候选 ID，不是现有可报成绩证明。

使用受控请求/时钟/微信宿主替身覆盖候选及错误表、请求计数、同源且严格路径参数、响应上限、弱网、无有效候选、打平、回执错误、短窗、双向预算、切网/后台与迟到回调，以及零新历史或成绩上报。详见[写入边界及任务](tasks.md#4-hub-模式接入与复核)。既有[体验版接线说明](../../../src/platform/speed-test/README.md)和[首页替身验收](../../../tests/speed-test-home/ACCEPTANCE.md)的旧清单、试验资格和 UAPI 部分仅代表迁移前环境，不能作为 Hub 模式接线或上线说明。

## 真实验收与人工恢复

本规划不执行或授权真实节点请求、微信后台配置、启用或发布。后续由另行授权人员提供以下证据，缺任一项保持关闭或候选池为空：

1. **逐节点准入。** 核对节点在中国大陆、维护主体、探测与双向验收及上线均免费且有书面许可、三端点/协议及请求并发/频率/字节额度。核对 Hub 可信入口、版本化已发布候选、节点健康和域名更新/停用机制；归属启用另验可信来源与告知选择，未知或不选择继续通用，不以 UAPI 复验替代。微信管理员核对 Hub 和所有节点的 `wx.request` 合法域名、端口、ICP、DNS、TLS、证书及域名容量。在实际基础库和 renderer 的 DevTools 及 iOS/Android 微信体验版关闭跳过校验与调试模式。换域名同样运营侧登记、Hub 复核，无需节点域名进客户端构建表。
2. **小样本与全轮。** 授权后才做最小测量：测 `/hello`、两档小下载大小（1 KiB、2 KiB）和 1 KiB 原始上传精确回执，对照客户端字节/计时和授权的节点计量或脱敏抓包。完整一轮记录同节点、首轮唯一候选请求、各请求有效字节、方向/全轮期限、短窗、部分失败。核对受控 HTTPS `302` 的目的端零请求。小样本、开发机证据和模拟器不等价于真机发布证据。
3. **发布矩阵。** 至少两条经签收且跨运营商或地域的节点；即使 Hub 成功只返回一条也不降此门槛。按拟开放的节点/档位在 iOS 和 Android 实测 Wi-Fi/蜂窝，记录微信版本、基础库、renderer、运营商、接入类型、选站结果、有效字节、窗口、时延、失败阶段和未覆盖组合。验证取消、Wi-Fi/蜂窝切换、离线、后台，以及 Wi-Fi→Wi-Fi 同类型切换有/无宿主事件并单列观测不足。授予测试额度的慢链路验证在途尾量和连续两个 1 秒观察窗无新增当轮负载；并确认 Hub 无传输流量、成绩接口无调用。记录不得包含真实应用标识、用户身份、原始出口地址或凭据。
4. **停用和恢复。** 许可撤销、域名未登记、固定大响应、字节回执不合规、无法阻止跳转、取消后仍继续加载或主机未通过时不准入/退出 Hub 候选。回退目录时仍应用现行准入及健康，空池返回 `503`，不复活旧节点。恢复以当前许可、微信域名和重新签收为准；发布由协调者按授权另行决策。

## 范围外的同步项

- 客户端配套规格已同步：[网络详情](../add-mini-program-experience/specs/network-information/spec.md#requirement-默认展示本次连接的公网出口)保留独立自查（D-07 后进入详情即自动展示，无手动查询入口），归属只在 Hub 推荐时使用；[历史](../add-mini-program-experience/specs/speed-test-history/spec.md)、[排行](../add-mini-program-experience/specs/speed-test-ranking/spec.md)及[成绩接入](../add-mini-program-experience/cloud-delivery.md#成绩接入及排行计算)限定为既有口径，Hub 当次结果不进入历史、成绩报告、排行或附件。批准新成绩口径后另立功能规格。
- 客户端仍待协调者复核 `openspec/changes/add-mini-program-experience/design.md` 的 Context、「本机记录和公开记录分别管理」及 Migration Plan 中未限定来源的「成功成绩」，以及同变更 `specs/mini-program-shell/spec.md` 的说明页问答「怎么回看或公开自己的成绩」中「成功成绩自动保存到本机历史」。两处均应区分既有可保存成绩与 Hub 当次结果。`specs/network-community/spec.md` 的附件选择已限定为已登记的本机成功记录，无需改变附件行为。
- 客户端 `docs/product/precision-speed.md` 的测速流程、结果、历史边界、说明页问答及当前网络段尾，与 `README.md` 的产品状态在对应交付阶段另行同步。Hub `design.md` 的文件传输与默认预算、`dispatch-plan.md` 的 C1/V1 协议表与文件 API 类别/构建命令由协调者同步；Hub 候选 API、错误码和节点准入不需要扩展字段。
