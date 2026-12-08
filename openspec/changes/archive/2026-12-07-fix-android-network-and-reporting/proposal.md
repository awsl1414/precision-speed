# Proposal

## Why

用户实测 1.0.5（Android / 小米 2211133C / 微信 8.0.80 / 基础库 3.13.2 / Wi-Fi 已连接）三个缺陷：

1. **信号强度恒「暂不可用」**
2. **局域网 IP 恒「读取失败」**（第二次回归）
3. **测速成绩上传失败** —— 结果页显示「这轮成绩还没有远端保存回执，暂时无法公开」

用户同时给出产品裁定：**「不要业务上的各种限制，一切从简，只有必须要的安全层面或者不设置门禁无法实现才需要考虑怎么做，禁止复杂设计限制」**。

## 已确认的事实

### 上报失败（数据库硬证据）

- 用户 11:52 测速，Hub `precision_speed_private_rounds` **最新记录是 10:16**，无 11:52 的行。
- 游客凭证签发接口正常（实测 `POST /results/guest-credentials` → `201`）。
- 失败发生在签发之后或压根没发起。

### 上报链路的门禁清单

`src/platform/hub/index.ts` 的 `confirmGuest()` 原来有七项判定：

```ts
if (!community || !available || transitioning || pending || active.size
  || expected !== snapshot || snapshot.kind !== 'unavailable') {
  return false
}
```

按用户裁定逐个判定：

| 条件                              | 性质                 | 处理                                     |
| --------------------------------- | -------------------- | ---------------------------------------- |
| `!community`                      | 装配缺失，功能不存在 | **保留**（无法实现）                     |
| `!available`                      | 请求出口不可用       | **保留**（无法实现）                     |
| `transitioning`                   | 时序                 | **删除**                                 |
| `pending`                         | 有登录确认在途       | **删除**（登录中不该阻止游客上报）       |
| `active.size`                     | 有其它请求在途       | **删除**                                 |
| `expected !== snapshot`           | 快照引用变了         | **删除**（调用方刚读的，没必要二次校验） |
| `snapshot.kind !== 'unavailable'` | 已是成员/游客        | **保留**（已是目标状态）                 |

删除后只剩三项：装配存在、出口可用、快照状态，并返回可分类的结果而不是一句 `false`。这就是「一切从简」。

```ts
if (!community) {
  return { ok: false, reason: 'no-community' }
}
if (!available) {
  return { ok: false, reason: 'unavailable' }
}
if (snapshot.kind !== 'unavailable') {
  return { ok: false, reason: 'already-set' }
}
```

### 其它业务门禁复核

| 门禁                                                          | 判定                                                   |
| ------------------------------------------------------------- | ------------------------------------------------------ |
| `REPORTING_READING_LIMITS`（下载 8e9 / 上传 8e8 / 时延 6000） | **保留** —— Hub 侧同样判定，客户端先行过滤避免无效请求 |
| `textLimits`（标题 40 / 正文 1000 / 回复 500）                | **保留** —— 数据库列宽约束                             |
| `COMMUNITY_MAX_IMAGE_BYTES`（20 MiB）                         | **保留** —— 传输上限                                   |
| 诊断开关默认关闭                                              | **改为默认可见**（开发构建）                           |
| 网络超时                                                      | 已统一（31s / 上传 61s）                               |

### 信号强度与局域网 IP

- 代码从不请求任何权限，`app.json` 无 `permission` 与 `requiredPrivateInfos`。
- Android 上 `getConnectedWifi` 的 `errCode 12006` 是「GPS 定位未开」，`12010` 是「取不到完整 WifiInfo」。
- `errCode` 保留已实现（`3a77a12`）并进了本地产物，但**用户装的是发布版**。
- **关键缺口**：诊断开关默认关闭，真机上没有任何输出。

## What Changes

- **拆掉上报的时序性门禁**：`transitioning`、`pending`、`active.size`、`expected !== snapshot` 全部删除。
- **上报失败可见**：`confirmGuest` 拒绝时给出原因分类，页面能显示具体原因。
- **诊断默认可见**：开发构建默认输出，正式构建默认关闭。
- **补权限请求**：Android 定位权限，被拒时给可操作提示。

## Capabilities

### Modified Capabilities

- `network-information`：网络字段失败的可诊断性与权限请求。
- `precision-speed-hub-api`：游客上报的确认条件与失败原因。

## Impact

`src/platform/wechat/`、`src/platform/hub/`、`src/features/network-info/`。Hub 侧不改。
