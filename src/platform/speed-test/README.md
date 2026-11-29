# 微信测速 Hub 接线与验收

小程序只从 Miniapp Hub 获取候选。公开配置是无凭据的 `VITE_PRECISION_SPEED_HUB_ORIGIN`（HTTPS DNS origin，可带端口）和 `VITE_PRECISION_SPEED_HUB_APP`（应用键，不是凭据）。任一缺失或无效时，测速不发请求。仅用户开始且宿主未报告离线时请求一次；选择「按出口归属推荐并测速」才传 `use_ip_hint=true`，普通开始不传。无登录、旧清单或测速 UAPI 回退，不把节点域名打进客户端下载清单。

受控构建只用空配置或固定替身，不执行联网。下列命令只验证测速入口关闭的构建：

```sh
VITE_PRECISION_SPEED_HUB_ORIGIN='' VITE_PRECISION_SPEED_HUB_APP='' \
VITE_PRECISION_NETWORK_INFO_PUBLIC_IP='' pnpm build --outDir .tmp/precision-speed-disabled
```

在合成输入的接线检查中，可把 Hub origin 设为 `https://hub.example.invalid`、应用键设为 `precision-speed`；只运行请求/时钟/连接替身。旧 `VITE_PRECISION_SPEED_TEST_MANIFEST`、`VITE_PRECISION_SPEED_TEST_EGRESS`、`VITE_PRECISION_SPEED_TEST_QUALIFICATION` 已不被小程序入口读取。旧传输用例用于守住复用的字节及宿主校验，不代表支持旧发布入口。

候选响应和字段按[跨端用例](../../../openspec/changes/add-network-speed-test/transport-decision.md#候选-api-与两端共用用例)校验。上下行用 `wx.request`，均直连锁定的 HTTPS 节点，不经 Hub。结果仅当次展示，不写历史、不进入排行或社区成绩报告。生产启用需协调者另行签收。

## 网络详情自查及恢复条件

详情有独立的 `VITE_PRECISION_NETWORK_INFO_PUBLIC_IP`。缺少有效配置时，详情的公网出口 IP 显示「未启用」，设备字段照常读取。只有用户点按专用按钮才查询。请求同时最多一份，限 1.2 秒及 4 KiB，无自动重试。开始测速、切换连接或离开详情会取消在途查询及清除旧地址。原始地址仅供在本机显示和复制。

由协调者取得单一第三方运营方对「当前网络详情手动自查」的正式许可。记录供应商显示名称、固定 GET 路径、匿名设备直连且无包内密钥、响应结构、共享出口限速和月额度，以及 IP 处理和保留说明。该供应商不用于 Hub 测速选点。旧测速调研仅提供历史线索，不是详情联调授权。

微信管理员在正式 AppID 下登记该供应商唯一的公网 HTTPS `request` origin。核对公网 DNS、所需 ICP、证书信任链及 TLS 1.2+。详情构建只接受默认 HTTPS 端口，配置省略 `:443`、路径和尾部斜杠，另填单一固定 `path`。接口不带标识参数或请求体。回执须为未压缩、未缓存且有精确 `Content-Length` 的 `200 application/json`，`ip` 为本次连接的公网 IPv4 或 IPv6 字符串，回执不含 `code` 字段。

先在获准入口取得 iOS 和 Android 微信体验设备的协议证据。按目标基础库与 renderer 核对域名及证书校验、HTTPS 302 不跟随、响应头、体积和超时取消。随后使用获批配置构建体验版，检查点按前零请求、Wi-Fi/蜂窝切换和迟到回执、复制、暂停及恢复，记录 AppID、版本、基础库、renderer 和配置修订，不记录原始公网地址。两端由协调者签收后才进入发布配置。 [传输准入依据](../../../openspec/changes/add-network-speed-test/transport-decision.md#真实验收与人工恢复)

独立配置要求 `enabled: true`、`version: 1`，以及 `provider`（详情用户可见的供应商名）、`approval`、`disclosure`、`domainRegistration`、`verification.ios`、`verification.android`、`requestOrigins`（只含上述一个 origin）和 `path`。记录字段填写 1–64 位可公开引用的记录标识，使用字母或数字开头，可含点、短横线、下划线。由发布流程注入已核准 JSON，详情自查单独验收时将 Hub 配置留空。

```sh
details_json=$(jq -ce . "$APPROVED_NETWORK_INFO_PUBLIC_IP_FILE") && \
VITE_PRECISION_SPEED_HUB_ORIGIN='' VITE_PRECISION_SPEED_HUB_APP='' \
VITE_PRECISION_NETWORK_INFO_PUBLIC_IP="$details_json" \
pnpm build
```

停用时清空 `VITE_PRECISION_NETWORK_INFO_PUBLIC_IP` 后重新构建并发布。

## 3.1 首次受限联调

此批仅有合成 Hub 响应、请求任务及宿主替身。真实节点、域名和协议未签收。后续另行授权人员按[真实验收与人工恢复](../../../openspec/changes/add-network-speed-test/transport-decision.md#真实验收与人工恢复)核对免费使用许可及 `request` 合法域名、TLS、固定协议小样本与单节点全轮，不从客户端构建配置注入节点。受控 302 必须确认目的地址没有承接请求；不能以 `redirect: 'manual'` 或单测代替目标微信宿主证据。

## 3.2 发布签收

H3 候选接口、两端联调及逐节点真机都仍待完成。覆盖 iOS/Android、Wi-Fi/蜂窝、预算与取消、实际字节确认及同类型 Wi-Fi 切换观测缺口。客户端不读取 Wi-Fi 身份来尝试补齐漏报。至少两个跨运营商或地域的合格节点签收后另行决定是否发布；服务端允许只返回一个候选不降低门槛。变更节点域名由微信运营侧登记并由 Hub 复核，不要求客户端重建。
