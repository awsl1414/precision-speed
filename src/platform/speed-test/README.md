# 微信测速发布与真机验收

`pnpm build` 在构建时读取两个 JSON 字符串。首版正式包使用空节点清单，出口查询关闭。

```sh
VITE_PRECISION_SPEED_TEST_MANIFEST='' \
VITE_PRECISION_SPEED_TEST_EGRESS='' \
VITE_PRECISION_SPEED_TEST_QUALIFICATION='' \
pnpm build
```

取得运营方许可并完成[正式 AppID 和真机验收](../../../openspec/changes/add-network-speed-test/transport-decision.md#真实验收与人工恢复)后，由发布流程从受版本管理的审批产物注入配置。例如发布环境已提供审批清单文件路径，并可选提供出口配置 JSON 时，运行以下命令。

```sh
manifest_json=$(jq -ce . "$APPROVED_SPEED_TEST_MANIFEST_FILE") && \
VITE_PRECISION_SPEED_TEST_MANIFEST="$manifest_json" \
VITE_PRECISION_SPEED_TEST_EGRESS="${APPROVED_SPEED_TEST_EGRESS_JSON:-}" \
VITE_PRECISION_SPEED_TEST_QUALIFICATION='' \
pnpm build
```

## 清单

`VITE_PRECISION_SPEED_TEST_MANIFEST` 接收 `{"version":1,"requestOrigins":[],"nodes":[]}` 形状的 JSON。`requestOrigins` 填已核对的微信 `request` 合法域名，使用 HTTPS origin，保留非默认端口，省略默认端口、路径和尾部斜杠。`nodes` 按归属未知时的备用顺序排列。

每条 v1 节点配置包含以下内容。字段结构可参照[协议校验器](manifest.ts)和[测试样本](../../../tests/speed-test-http/fixture.ts)。

- `enabled: true`、`protocol: "speedtest-cn-variable-v1"`、稳定 `nodeId` 和 `label`。`origin` 必须在 `requestOrigins` 中。
- `providerNodeId`、`operator`、`city`、大陆省份代码 `province`、运营商代码 `carrier` 和 `approval`。`approval` 引用该运营方对该入口的批准记录。
- `endpoints.ping`、`endpoints.download`、`endpoints.upload` 固定逐节点验收的路径、状态码及正文、媒体类型或精确回执格式。可选 `cacheBusterParam` 填已验收的去缓存参数。
- `profiles.wifi` 和 `profiles.conservative` 只声明已验收的档位，填写 `methodId`、双向步长与请求或响应上限，以及 `verification.ios`、`verification.android` 对应的真机记录。数值须匹配 `SPEED_TEST_METHODS` 的 v1 口径。

省略清单、JSON 无法解析或版本不受支持时，候选为空。校验失败的节点、档位及重复节点 ID 会被排除。只保留已批准的启用条目。需要停用时移除相应条目或档位并重新构建，全部停用使用上面的空配置命令。

## 可选出口查询

`VITE_PRECISION_SPEED_TEST_EGRESS` 接收一个 UAPI 自查配置对象。生产启用需要 `enabled: true`、`approval` 指向生产直连许可和额度记录、`disclosure` 指向用户告知记录，以及 `requestOrigins` 含获批的 UAPI 标准 HTTPS origin（域名 `uapis.cn`，省略端口及路径）。省略配置、JSON 损坏或校验失败时，按未知归属探测可用节点。

构建时注入的配置会进入小程序包。审批、域名登记、真机和告知字段只填可公开引用的记录标识，密钥、账号和用户数据保留在包外。修改后重新构建。

只有用户发起测速、连接在线或类型未知且存在适用节点时，配置启用的出口查询才执行。每轮最多一次，限 1.2 秒及 4 KiB，原始地址和归属不进入成绩及历史。网络详情和首页摘要的独立公网 IP 查询保持关闭，测速期间通过这两个页面不会发起额外的出口请求。

## 3.1 首次受限联调

有权限的验收人员先确认运营方许可覆盖小样本和选定档位的全轮流量，核对三个端点、协议、频率和流量额度。用正式 AppID `wx4019422773c0513e` 在微信后台核对已登记的 HTTPS `request` 合法域名及端口，核对 DNS、证书和 TLS。关闭 DevTools 跳过域名/TLS 校验和真机调试模式。进入首测前，在运营方许可的受控 HTTPS 入口确认目标基础库、renderer 和真机上的 302 处理没有跟随跳转。保留这些检查的记录。 [接入条件与传输裁决](../../../openspec/changes/add-network-speed-test/transport-decision.md#真实验收与人工恢复) · [重定向前置检查](../../../openspec/changes/add-network-speed-test/research.md)

为单个节点和单个流量档准备受版本管理的 JSON。以下字段均必填。

- `kind`、`version` 固定为 `"device-qualification"` 和 `1`。
- `revision` 填此次配置的唯一修订标识，1–64 个英文字母、数字、点、下划线或短横线。
- `domainRegistration` 填正式 AppID 下的合法域名登记记录标识，`requestOrigins` 填仅含该 HTTPS origin 的数组。
- `profile` 在 Wi-Fi 下填 `"wifi"`，在蜂窝下填 `"conservative"`。先核对 **12.09375 MiB** 或 **3.09375 MiB** 的全轮吞吐负载上限，并额外计入小样本、轻量响应、HTTP/TLS 和取消尾量。
- `node` 复用上文的 `protocol`、归属与节点标识、`origin` 和 `endpoints`。其中 `approval` 引用运营方的**受限验收**许可。体验输入无须填写 `enabled`、`profiles` 或双端 `verification`。

以空发布清单及空出口配置构建。由有权限的人员在正式 AppID 下将该构建交给获准的体验成员。记录 Git 提交、体验版标识、清单修订和文件摘要。

```sh
qualification_json=$(jq -ce . "$SPEED_TEST_QUALIFICATION_FILE") && \
VITE_PRECISION_SPEED_TEST_MANIFEST='' \
VITE_PRECISION_SPEED_TEST_EGRESS='' \
VITE_PRECISION_SPEED_TEST_QUALIFICATION="$qualification_json" \
pnpm build
```

1. 在 iOS 或 Android 微信体验设备确认 AppID、体验版、实际基础库、renderer、微信及系统版本、当前网络和已知运营商。保持当前网络，在测速首页点击「开始测速」。应用串行检查约定的轻量响应、1 KiB 下载、2 KiB 下载和 1 KiB 原始二进制上传。小样本最多 10 秒，下载须同时通过响应头和真机负载长度检查，上传须有精确回执。用运营方记录或获准抓包核对上传实际字节，并确认载荷以 `00 80 ff` 开头。
2. 看到小样本通过的提示后保持应用在前台并再次点击「开始测速」。在 30 秒内检查同一节点的探测和七个正式请求、三项结果及本机历史。验收轮次以 `local-` 开头，无排行上报资格。切网或切后台后需重新通过小样本。
3. 小样本及全轮在前台结束时会复制验收 JSON。全轮 JSON 附带本次通过的小样本记录，等全轮结束后再离开小程序，把记录贴到验收单。保留配置修订、开始时间、每个有效样本的阶段、字节和耗时、全轮结果或停止原因，以及节点侧或抓包证据。另记实际网络开销、失败时的阶段和本机历史记录。小样本失败时先保留记录，再按许可及协议复核。切后台和剪贴板不可用时，以节点侧或获准抓包记录和真机观察为准。

只有宿主报告正式 AppID 和 `trial` 且验收输入通过校验时，才提供上述入口。验收配置只给一个节点提供一个档位，出口查询关闭。宿主确认为 `release` 时，测速只读取正式配置。体验包应在验收结束后停用，正式包使用本页开头的发布构建命令。

## 3.2 发布签收

首测记录只证明该设备与该网络下的可行性。发布前按传输裁决复核拟启用节点和档位的 iOS/Android、Wi-Fi/蜂窝矩阵、出口归属与回退、至少两个不同地区或运营商组的合格节点，并保留失败、慢链路、档位预算、实耗和取消尾量。取消时要有证据证明连续两个 1 秒观察窗无新增业务负载，同时覆盖断网、切网、切后台和重试。将审核通过的双端记录分别引用到正式清单的 `verification.ios`、`verification.android`，交协调者决定启用批次。 [发布签收与停用条件](../../../openspec/changes/add-network-speed-test/transport-decision.md#真实验收与人工恢复)

单节点、单档位的证据可分别用 3.1 的体验入口采集。拿到双端记录和出口查询所需审批后，使用正式清单及获批出口配置在体验版复核多节点选点和出口回退，发布开关由协调者签收后再开启。构建该体验版时清空 `VITE_PRECISION_SPEED_TEST_QUALIFICATION`。
