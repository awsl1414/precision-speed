# Proposal

## Why

用户裁定产品设计：**进入小程序就能看到公网 IP 和局域网 IP；测速时也不应暂停；只有检测到切换网络才刷新，其余时刻都要显示，包括测速时。**

当前实现与这条要求有三处冲突：

1. **测速期间主动暂停公网出口查询。** `network-info/index.ts` 的 `resetPublicIp` 在 `speedTestActive` 为真时返回 `{ status: 'paused' }`，页面显示「测速中暂停」。真机截图（23:58）确认这个状态会出现。
2. **首页的公网出口字段恒为「暂不可用」。** `NetworkSummary.publicIp` 只在初始值与 `setOffline` 里被写成 `unavailable`，真正的地址只存在于 `details.publicIp`。首页渲染的是 `summary.publicIp`，所以永远看不到地址。
3. **首页不显示局域网 IP。** 首页「当前网络」区块只有「信号强度」与「公网出口 IP」两列，没有局域网 IP。

用户实测截图同时暴露了第四个问题：局域网 IP 在真机上报「读取失败」，说明宿主回执虽然已能区分四态，但真实失败原因仍未解决。

## What Changes

- **取消测速暂停。** 测速期间照常显示公网与局域网 IP，不进入 `paused`。测速开始与结束都不改变这两个字段的值。
- **首页显示两个 IP。** 首页「当前网络」区块同时显示公网出口 IP 与局域网 IP，与详情页同源、同格式。
- **刷新只由切网触发。** 两个 IP 在进入页面时读取一次，此后只在检测到网络切换时清除并重读。失败后由用户主动刷新，不自动重试。
- **局域网 IP 的真机失败继续排查。** 四态回执与诊断开关已就位，本变更要求用它拿到真机 `errMsg` 并定位责任层。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `network-information`：两个 IP 的展示时机与刷新条件。取消测速暂停；首页与详情页展示同一份地址；刷新只由切网与用户主动操作触发。

## Impact

- `src/features/network-info/index.ts`：`resetPublicIp` 去掉 `speedTestActive` 分支，`NetworkSummary` 携带两个地址。
- `src/platform/wechat/speed-test-runtime.ts`：不再因测速状态调用 `setSpeedTestActive`。
- `src/pages/index/index.vue`：首页「当前网络」区块加局域网 IP，公网 IP 改读实际地址。
- `src/pages/network-info/index.vue`：暂停文案随之移除。
- 测试：`tests/network-info/`、`tests/speed-test-home/`。
- 文档：`docs/product/precision-speed.md`（展示时机与刷新条件）、`openspec/changes/add-mini-program-experience/specs/network-information/spec.md`。
