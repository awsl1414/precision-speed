# Design

## Context

产品设计要求见 `proposal.md`。现状与要求的差距：

**暂停逻辑。** `network-info/index.ts` 的 `resetPublicIp` 是唯一产生 `paused` 的地方：

```ts
const status = speedTestActive ? 'paused' : offline ? 'offline' : connection.status === 'loading' ? 'checking' : 'pending'
```

`setSpeedTestActive` 由 `speed-test-runtime.ts:70` 在测速状态变化时调用。要取消暂停，这两处都要动。

**首页字段恒不可用。** `NetworkSummary.publicIp` 只在初始化（`index.ts:53`）与 `setOffline` 里被写成 `unavailable`，真正的地址在 `details.publicIp`。首页渲染 `summary.publicIp`，所以永远显示「暂不可用」。这不是暂停造成的，是字段从未被同步。

**首页没有局域网 IP。** 模板里「当前网络」区块只有信号强度与公网出口 IP 两列。

## Goals / Non-Goals

**Goals**

- 首页进就能看到两个 IP，测速期间不变
- 刷新只由切网与用户主动操作触发

**Non-Goals**

- 不改公网出口的查询协议、预算与失败语义
- 不改局域网 IP 的宿主读取方式（已知失败原因待真机取证）
- 不为首页新增网络请求：首页与详情页共用同一份数据

## Decisions

### 决策 1：删掉 `speedTestActive` 与 `paused`，不保留分支

产品要求是「测速时也显示」，那 `paused` 就没有存在意义。保留状态会造成两条路径。

代价：`setSpeedTestActive` 的调用方（`speed-test-runtime.ts`）要一并删掉。若将来有「测速时降低查询频率」的需求，那是新的性能决策，届时再引入。

### 决策 2：`NetworkSummary` 携带两个地址，首页直接读

首页渲染 `summary.publicIp` 是对的——首页只该读摘要。问题在于摘要里这个字段从未被写入真实值。

改法：`publish()` 时把 `details.publicIp` 的有效地址同步进 `summary.publicIp`，`localIp` 同理加进 `NetworkSummary`。

备选：让首页直接读 `details`。缺点是把详情级数据结构暴露给首页，且首页当前只订阅 `subscribeSummary`。放弃。

### 决策 3：刷新时机收口到 `refresh()`，由切网与显式调用触发

`subscribeConnection(refresh)` 已经是切网回调。要保证的是**没有别的路径**触发重读：去掉 `setSpeedTestActive` 的副作用后，剩下的触发点就是切网与页面 `refresh()`。

`subscribe` 里现有的「首次订阅时 refresh」保留——那是进入页面的第一次读取。

## Risks / Trade-offs

- **测速期间发起公网查询会抢带宽** → 这是原本 `paused` 存在的理由。但查询是单次、限 1.2 秒 4 KiB，且只在进入页面时发起一次；测速开始时不会新发查询，只是**不因测速而丢弃已取得的地址**。风险可控。
- **首页从 `unavailable` 变成真实地址，可能影响布局** → 地址比「暂不可用」长，需确认两列布局不溢出。
- **局域网 IP 仍读不到** → 本变更让它显示「读取失败」而不是「暂不可用」，但真机失败原因未解。用户仍会看到失败态，只是文案更准确。这是可接受的中间状态，不是终点。

## Migration Plan

单步发布。无数据迁移。

回滚：恢复 `speedTestActive` 分支与首页字段即可。

## Open Questions

无。三条要求都可直接实现；局域网 IP 的成功率取决于真机取证，与本变更的展示逻辑解耦。
