# 微信首页 V1 测速接线

首页从 `src/platform/wechat/speed-test-runtime.ts` 取得会话。`composeV1SpeedTest` 只认一个无凭据的 HTTPS DNS origin（含可选端口）及应用键（`VITE_PRECISION_SPEED_HUB_ORIGIN` / `VITE_PRECISION_SPEED_HUB_APP`）。配置信息本身不授予网络权限。固定微信装配不注入可信传输；即使两项都有值，点按仍只确认粗粒度连接，随后提示「测速服务暂不可用」，不会向候选目录或节点发送请求。保留可重试入口，不回退到旧应用根路径、静态节点、UAPI、旧 HTTP 协议或云。旧静态试验和成绩登记代码不参与首页 V1 路径；独立网络详情不在本次迁移范围内。

## 组合契约

- 可信的候选 GET 端口绑定唯一配置的 origin；起测且未离线才发一次 `/api/v1/apps/{app}/precision-speed/speed-tests/candidates?use_ip_hint=false`。只有起测时独立设置已同意才传 `true`，缺该设置的装配显式返回不同意；首页不再以单轮按钮请求授权。未读取系统代理时不传该字段。端口必须在宿主层保证精确 TLS 目标、无跳转、无 cookie/会话/隐式凭据、无隐式重发、解码前限体及有界取消；接口不提供可选凭据或请求体。关闭生产装配不是这些特性的验证。
- 支持键查询只筛出候选，适配器还须离线按完整地址和用途验证同一候选的许可、目标 AppID 和端点指纹。控制口只返回已确认的往返事实，HTTPS 与 WSS 不互代；选点耗时不充当正式延迟或 RTT。最多三站共 1.2 秒，弱网前两站共 2 秒，平手依 Hub 顺序；锁定后，同一站测三次正式往返取中位数，然后同轮有效下载、服务器实收上传。无合格站、超时、不同代次的事实或方向失败不换站。30 秒全轮与快照/各阶段的较早截止生效；429 有效等待期内不重发，届满仍需用户触发。
- 页面只拿 `home`。可信组合层可以绑定某次 `startRound()` 的句柄；其中 `completion` 只在同站同轮且有效时延和双向完结时给快照、端点指纹、测量轮次、站点、设备完成时间和原始字节/有效耗时。合成测试验证该事实不从 UI 值反推。它不是 `QualifiedCompletion`：对接 `f7635968` 的工位仍须在同一次主动起测捕获原授权/代次，提供安全 UUIDv4、获准方法、独立上报登记与有效策略，在原上下文复核后绑定。这里的 `hub-local-*` 不是私传 ID，适配键也不是方法 ID。未接任何授权查询、身份/凭据、私存、排行对比、历史写入、社区附件或自动补报。终态仅当次展示。
- 前台页面隐藏（例如导航到详情或历史）不终止；首页卸载或现有 App Hide、粗粒度宿主切网/断网事件及手动取消先封存，再释放任务与计时。旧连接快照、候选或方向回执不能开启下一阶段。测速不借用详情 IP 或 Wi-Fi 身份；宿主未发同类型切换事件时不宣称可检测。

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

## 本窗验证与用户手测边界

在隔离工作树只桥接现有离线依赖（无安装），用网络封锁运行本仓测试：

```sh
sandbox-exec -p '(version 1) (allow default) (deny network*)' ./node_modules/.bin/wv prepare
PS_CANDIDATE_FIXTURE=/path/to/ps-speed-score-reconciled.HE1rfb9i/fixture-v1.json \
  sandbox-exec -p '(version 1) (allow default) (deny network*)' node --test \
  tests/speed-test/candidate-core.test.ts tests/speed-test-home/{v1-home,release-runtime,rendered-start}.test.ts
tsc --ignoreConfig --noEmit --strict --skipLibCheck --allowImportingTsExtensions --module esnext --moduleResolution bundler --target es2022 --lib es2022 --types miniprogram-api-typings,weapp-vite/client src/platform/wechat/speed-test-runtime.ts
tsc --ignoreConfig --noEmit --strict --allowImportingTsExtensions --module nodenext --target es2022 --lib es2022 --types node tests/speed-test-home/v1-home.test.ts
VITE_PRECISION_SPEED_HUB_ORIGIN='https://hub.example.invalid' VITE_PRECISION_SPEED_HUB_APP='ps-a' \
VITE_PRECISION_CLOUD_ENV='' VITE_PRECISION_NETWORK_INFO_PUBLIC_IP='' \
  sandbox-exec -p '(version 1) (allow default) (deny network*)' ./node_modules/.bin/wv build --outDir .tmp/ps-v1-screen
git diff --check
```

固定的合成夹具校验 SHA-256，不复制到本仓。正向链路使用同一装配工厂的内存端口；固定发行装配的实际编译首页通过 Node 触发 UI 事件，检查不可用、待测/轮次/单位弹层和入口，未把替身放进默认构建。旧 Hub HTTP 验收见 Git 基线（不作为现行验收）；Hub WIRE 报告仅为本窗的只读合同输入。整仓 `vue-tsc` 仍报基线 B2 测试中 Node types 和相随收窄错误，已在干净基线复现；未改共享代码或类型配置。

用户手测需另行授权：首先在目标 AppID / 基础库 / renderer 上证明匿名候选端口来源、TLS、重定向目标零命中、零环境凭据/隐式重发、限体与取消边界；再核 WSS 两栏与精确端口许可、协议、计量和字节事实。通过后，用明确含该适配的构建在 iOS/Android 微信的 Wi-Fi/蜂窝覆盖实测、短窗、尾量、切网、后台和无事件的同类 Wi-Fi 缺口，至少两站并单列待测律动与导航的真实宿主证据。本窗未访问 Hub/节点、DevTools 或真机，不是整页、整包、退云、双仓或 3.2 验收。
