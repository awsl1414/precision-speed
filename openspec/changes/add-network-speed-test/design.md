# Design

## Context

基线 6865ea3aebac498e31776fd14485d4cf461085c6。原 hub-candidates.ts 接收 HTTPS 三元组、transport.ts 做定长 HTTP 和旧 ACK，只能作为被替换的实现证据。[原传输决策](transport-decision.md)只记录旧冻结走法，不作现行实施或验收指令。原规格「地址异常和节点更新」「短窗结果受预算限制」「只有一个可用候选或传输不兼容」可在同一基线的同路径原规格查看；继续验证地址拒绝、短窗标注、单候选不是发布签收，不继承 HTTP 三元组、固定采样或旧协议。

## Goals / Non-Goals

先交可测的候选、时间预算、socket 生命周期和同轮完成边界；不在代码或夹具写真实节点或自拟线协议，不接第二个业务后端，不做联调。

## Decisions

- 页面只协调状态，features/speed-test 持有轮次、时钟、上限、计量和撤销；platform/speed-test 负责严格 DTO；platform/wechat/speed-test-runtime 通过统一 Hub origin/应用键及宿主端口组装。无有效 Hub 配置不外呼；没有产品独立开关。
- 用真实 wechat SocketTask 形状承载、超时、关闭和释放；异步结果持轮次/连接句柄并核当前代。有效下载结束及同轮归因的服务端实收确认是抽象完成事实，不把回调当实际帧。未注册适配器不打开真实连接。连接/延迟定义、初始化、消息和计量须运营方获准证据才填实。
- 选站只用粗粒度 getNetworkType/网络监听，订阅先于读取，迟到初始状态不覆盖更新；已检测到同类型切换也终止，不调用定位、Wi-Fi 身份或出口自查。取消、离页或后台先封存再停止。详情公网入口不作测速支援，按体验规格独立处理。
- 使用 Hub 匿名候选、用户授权后的成绩服务，已确认的本机结果不依赖它们。前端项目仅看同版合成夹具，不引入 Hub 运行依赖。单位、动画、既有原生能力保留。

## Migration Plan

删除静态与旧 HTTP 适配、独立 Hub/旧节点配置和生产 fallback；无资料停在暂不可用。源与产物退云闭包由配对体验变更收口。历史证据只标明原版本；不复跑旧跨端/旧云门。

## HTTP Contract

以下 API 以前缀 `/api/v1/apps/{app}/precision-speed` 为准。新增网络详情配套只读建议见末节，与候选不联锁。`GET /speed-tests/candidates`（`listPrecisionSpeedCandidates`）纯匿名，不解析或发送会话／游客凭据。仅接受可选 `use_ip_hint`（默认 false）和 `has_system_proxy`（缺省未知），值须为字面 true/false；删除无排序语义的 `network_type`。损坏的百分号编码/畸形查询 400 `bad_request`；未知、重复或非字面布尔值 422 `invalid_input`；未知、停用或非本产品应用 404 `not_found`；配额 429 `too_many_requests` 带正整数秒 `Retry-After`；无合格项、快照不可读/过期、作业停/故障 503 `service_unavailable`，无可信恢复期限时不带 `Retry-After`。沿用 `{code,message,details}`（无安全细节为 `null`；客户端校验必要字段，允许已确认的相容新增字段）、可信 `x-request-id`、`Cache-Control: no-store`；隐式 HEAD 同状态和头但无正文。旧应用根测速路径 404，无别名，不回显身份、原始出口及后台证据。

200 的必需形状（合成示例）：

```json
{
  "version": 1,
  "snapshotVersion": "fixture-release-1",
  "asOfMs": 1796083200000,
  "expiresAtMs": 1796083260000,
  "candidates": [{
    "id": "fixture-site-a",
    "label": "合成站 A",
    "operator": null,
    "province": null,
    "city": null,
    "adapterId": "fixture-completion-v1",
    "expiresAtMs": 1796083260000,
    "socketUrl": "wss://node-a.example.invalid:51090/ws",
    "control": { "kind": "https-request", "url": "https://node-a.example.invalid:51090/hello" },
    "budget": {
      "selectionMaxMs": 1200,
      "selectionMaxRequests": 1,
      "downloadMaxMs": 6000,
      "uploadMaxMs": 6000,
      "downloadMaxBytes": 65536,
      "uploadMaxBytes": 65536,
      "totalMaxBytes": 131072
    }
  }]
}
```

- `version` 是外层 DTO 整数，目前只认 1，不等于路径 v1、目录网页 `ver=2`、`adapterId` 或成绩 `methodId`。`snapshotVersion` 为不透明发布代，不参与排序或拼端点。候选 1–6 项，有序、ID 唯一，按实际 WSS 目的地去重；`id` 是不透明来源节点身份。ID、版本标识和适配键 1–128 ASCII `[A-Za-z0-9._-]`；展示名 1–80 字符且无控制字符；三个地区/运营商字段为同类文本或 null；URL ≤2048 ASCII 字节；响应解码 ≤32 KiB。严格验证必需字段，容许无害新增响应字段。
- `adapterId` 仅选择已支持且获准的适配器；当前无生产可用值。示例值只注入测试，不实现节点帧。`control` 是标记联合：`{kind:"https-request",url:<HTTPS>}` 表示选站/测延迟实际用 `wx.request`；`{kind:"socket"}` 表示相关操作由获准 WSS 适配器完成。两者均需 `socketUrl`。HTTPS 控制如获准只作请求时延/存活，不称 TCP RTT；具体调用、延迟起止与呈现来自获准协议。不冻结示例路径、端口、参数、节点确认或应答细节，不得派生或补猜 URL。真实适配器只接运营方获准的精确端点和参数规则；缺证据不连接或下发。**吞吐方向不由此联合决定：** 上传端点 `uploadUrl` 是候选上的独立绝对 HTTPS 端点，下载源是响应顶层与 `candidates` 同级的 `download.url`（T115：镜像或节点由运维配置选定，客户端不感知、不回退），两者都由适配器用 `wx.request` 实测，只有时延走 WSS。
- URL 必须是绝对 HTTPS/WSS 规范完整多标签 ASCII DNS 主机，**候选的 `uploadUrl` 与 `socketUrl` 同主机同端口**（`control` 端口可独立，按 `requestdomain` 逐条登记），无凭据、片段、跳转、IP、尾点、通配、控制字符或未获准参数。批次级 `download.url` 只要求绝对 HTTPS、无 query、无 fragment、指向一个文件：镜像与节点是两台不同主机，它不参与同源检查，但它的 origin 同样必须登记进 `requestdomain`。在 URL 库折叠默认端口前保留原始 authority 的显式形态（端口 1–65535）；端点按验证后的原文使用。外层或结构畸形、重复 ID/目的地拒绝整批；未知适配器不连接，过滤后空则不可用；禁止回退或复用旧响应。
- 时间为 JSON 安全整数 Unix 毫秒。节点截止取目录、许可、域名、健康及发行有效期最早；已知撤销、故障、代次或端点变化在下一次读取即时阻断。 `expiresAtMs` 取该批节点截止及发布上界的最小值，不能晚于任何节点；`asOfMs >= expiresAtMs` 不返回 200。客户端用请求发起的单调时刻加 `(expiresAtMs-asOfMs)` 保守算截止，该值只表达快照自身有效期；整轮截止由本批 `budget` 推导（前序阶段上限之和 + 双向窗口 + 6 秒余量），两者取较早者，阶段截止再与整轮截止取较早者；收到时、阶段前、运行中抵达等号均终止，迟到不续期。已在途物理传输不保证追回。
- 预算为正整数，取许可和产品较低上界：`selectionMaxMs` ≤2000（普通仍最多并发探 5 站共 ≤1200 ms、弱网最多 2 站共 ≤2000 ms），`selectionMaxRequests=1` 指每站一次获准测量交换而非帧数；每方向 ≤6000 ms，方向载荷不超过总上限；有效载荷总上限取声明与 Wi-Fi 12,681,216 字节或蜂窝/未知 3,244,032 字节的较低者。许可另涵盖握手、控制、帧、尾量及计费，无法表达或执行则不发布。达到预算且有效窗口不足 1000 ms 时，仅完整有效方向显示受限读数；不为凑时间额外发样本，部分/无有效完结不算成功。
- 域名按实际请求方对账：Hub HTTPS API 与必要的 `wx.request` HTTPS 控制入口 → 目标真实 AppID 的 `requestdomain`，精确主机、协议和端口形态，省略与显式 `:443` 不互认；`wx.connectSocket` WSS → `wsrequestdomain`，完整主机、协议，微信该栏按域名覆盖端口（如权威只读证据不同先更合同和夹具），并永远另验运营许可中的具体端口。仅后台采集/探针不要求微信栏，但都验许可、TLS 和公网目的地。两栏不互代，不用父域/通配，不写微信配置。
