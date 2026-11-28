# 微信测速发布配置

`pnpm build` 在构建时读取两个 JSON 字符串。首版正式包使用空节点清单，出口查询关闭。

```sh
VITE_PRECISION_SPEED_TEST_MANIFEST='' \
VITE_PRECISION_SPEED_TEST_EGRESS='' \
pnpm build
```

取得运营方许可并完成[正式 AppID 和真机验收](../../../openspec/changes/add-network-speed-test/transport-decision.md#真实验收与人工恢复)后，由发布流程从受版本管理的审批产物注入配置。例如发布环境已提供审批清单文件路径，并可选提供出口配置 JSON 时，运行以下命令。

```sh
manifest_json=$(jq -ce . "$APPROVED_SPEED_TEST_MANIFEST_FILE") && \
VITE_PRECISION_SPEED_TEST_MANIFEST="$manifest_json" \
VITE_PRECISION_SPEED_TEST_EGRESS="${APPROVED_SPEED_TEST_EGRESS_JSON:-}" \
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

两个配置都会进入小程序包。审批、真机和告知字段只填可公开引用的记录标识，密钥、账号和用户数据保留在包外。配置只在构建时注入，修改后重新构建。

只有用户发起测速、连接在线或类型未知且存在适用节点时，配置启用的出口查询才执行。每轮最多一次，限 1.2 秒及 4 KiB，原始地址和归属不进入成绩及历史。网络详情和首页摘要的独立公网 IP 查询保持关闭，测速期间通过这两个页面不会发起额外的出口请求。
