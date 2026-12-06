# Tasks

## 1. 取消测速暂停

- [ ] 1.1 `network-info/index.ts` 的 `resetPublicIp` 删掉 `speedTestActive ? 'paused' : ...` 分支，`paused` 从 `PublicIpField` 联合类型里移除。验证：`rg -n "paused" src/features/network-info/` 无残留；类型检查通过。
- [ ] 1.2 删除 `speedTestActive` 状态与 `setSpeedTestActive`，同步删掉 `speed-test-runtime.ts:70` 的调用。验证：`rg -n "setSpeedTestActive|speedTestActive" src/` 无残留。
- [ ] 1.3 删除页面「测速中暂停」文案与对应分支。验证：`rg -n "测速中暂停" src/` 无残留。
- [ ] 1.4 用例：测速开始与结束都不改变 `publicIp` / `localIp` 的值。验证：新增用例断言测速状态变化前后 `details.publicIp` 与 `details.localIp` 相等。

## 2. 首页显示两个 IP

- [ ] 2.1 `NetworkSummary` 增加 `localIp`，`publish()` 把 `details.publicIp` 的有效地址与 `details.localIp` 同步进摘要。验证：用例断言取得地址后 `summary.publicIp` 与 `summary.localIp` 都是 `available`。
- [ ] 2.2 `src/pages/index/index.vue` 的「当前网络」区块加局域网 IP，公网 IP 改读同步后的真实值。验证：渲染用例断言首页同时出现公网地址与局域网地址；两列布局不溢出。
- [ ] 2.3 `formatNetworkSummary` 同步处理新增字段。验证：`rg -n "formatNetworkSummary" src/` 的每个调用点都与新结构一致。

## 3. 刷新时机

- [ ] 3.1 确认只有切网与用户主动刷新触发重读；测速、页面重进、定时器都不触发。验证：用例断言测速前后无新增读取；离开再进入页面不重新读取。
- [ ] 3.2 读取失败后不自动重试，保持失败态直到用户刷新或切网。验证：用例断言失败后无自动重试调用。

## 4. 文档

- [ ] 4.1 同步 `openspec/changes/add-mini-program-experience/specs/network-information/spec.md`（已由协调方改过测速相关场景，本工位核对无残留冲突）。验证：`rg -n "测速期间不查询|测速开始清除" openspec/` 无结果。
- [ ] 4.2 核对 `docs/product/precision-speed.md` 的展示时机与刷新条件与实现一致（协调方已改，本工位核对）。验证：文档描述的三条（进页面即显示、测速不暂停、只在切网刷新）都能在代码里找到对应。
