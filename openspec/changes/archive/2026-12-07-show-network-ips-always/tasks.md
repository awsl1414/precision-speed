# Tasks

## 1. 取消测速暂停

- [x] 1.1 `network-info/index.ts` 的 `resetPublicIp` 删掉 `speedTestActive ? 'paused' : ...` 分支，`paused` 从 `PublicIpField` 联合类型里移除。验证：`rg -n "paused" src/features/network-info/` 无残留；类型检查通过。
- [x] 1.2 删除 `speedTestActive` 状态与 `setSpeedTestActive`，同步删掉 `speed-test-runtime.ts:70` 的调用。验证：`rg -n "setSpeedTestActive|speedTestActive" src/` 只剩广告模块自己的同名输入（测速期间抑制广告，与本字段无关，未改动）。
- [x] 1.3 删除页面「测速中暂停」文案与对应分支。验证：`rg -n "测速中暂停" src/` 无残留。
- [x] 1.4 用例：测速开始与结束都不改变 `publicIp` / `localIp` 的值。验证：`tests/network-info/public-egress.test.ts` 用真实测速轮次断言起测不中止在途查询、不新发查询，结束时地址不变、不重查。

## 2. 首页显示两个 IP

- [x] 2.1 `NetworkSummary` 增加 `localIp`，`publish()` 把 `details.publicIp` 的有效地址与 `details.localIp` 同步进摘要。验证：`tests/network-info/network-information.test.ts` 断言摘要订阅自身即取得两个地址，且首页摘要与详情页是同一个对象。
- [x] 2.2 `src/pages/index/index.vue` 的「当前网络」区块加局域网 IP，公网 IP 改读同步后的真实值。验证：`tests/speed-test-home/rendered-start.test.ts` 断言编译产物的首页区块同时绑定 `summary.publicIp` 与 `summary.localIp`，闭锁时公网显示暂不可用、局域网照常显示，失败时显示「读取失败」且不隐藏公网地址。布局保留双列，局域网地址单独一行（见下方说明）。
- [x] 2.3 `formatNetworkSummary` 同步处理新增字段。验证：调用点只有首页与网络详情页，两处都按新结构读字段；详情页只读 `connection` 与 `signal`，不受影响。

## 3. 刷新时机

- [x] 3.1 确认只有切网与用户主动刷新触发重读；测速、页面重进、定时器都不触发。验证：`network-information.test.ts` 断言进入一次后进入详情、离开再进入都不新增读取，只有 `refresh()` 与切网才重读；页面都不在时切网只作废在途回执，下次进入再读。首页渲染用例断言 `getLocalIPAddress` 与匿名公网查询各只调用一次。
- [x] 3.2 读取失败后不自动重试，保持失败态直到用户刷新或切网。验证：`network-information.test.ts` 断言失败后多轮事件循环内 `readLocalIp` 调用次数不变，刷新与切网才 +1。

## 4. 文档

- [x] 4.1 同步 `openspec/changes/add-mini-program-experience/specs/network-information/spec.md`（已由协调方改过测速相关场景，本工位核对无残留冲突）。验证：`rg -n "测速期间不查询|测速开始清除" openspec/` 无结果。核对时清掉两处残留：「两类 IP 通过当前网络详情供本人查看，首页摘要保持独立公网查询关闭」与局域网 IP 失败时「显示暂不可用」的旧表格行（早已按设备不支持/读取失败四态交付）。
- [x] 4.2 核对 `docs/product/precision-speed.md` 的展示时机与刷新条件与实现一致（协调方已改，本工位核对）。验证：进页面即显示＝首次订阅触发一次 `refresh()`；测速不暂停＝公网字段与测速状态无耦合；只在切网刷新＝`connectionChanged` 与显式 `refresh()` 是仅有的两个重读入口。

## 布局说明

首页「当前网络」区块原为「信号强度 | 公网出口 IP」双列（设计稿内容宽 322px、每题 139px、文字宽 117px）。在 375pt 屏幕上三等分后每题只有约 101px（文字约 79px）。按设计字体（Inter Semi Bold 16px）实测：`192.168.1.23` 宽 95px，最长的 IPv6 地址宽 309px。因此三项等分连常见 IPv4 都放不下，会折行并与「信号强度」高度不齐。

所以保留双列不动，局域网 IP 独占一行并与上方标签左对齐（375pt 屏幕上文字宽约 281px）：IPv4 一行完整显示，最长的 IPv6 折成两行，与详情页允许长地址换行的做法一致。
