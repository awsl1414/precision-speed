# C1 匿名榜单隔离验证

`PS.SCORE.C1-ANON-BOARD.Verify`（`task_10a358da4426`）：在受控宿主下，排行可独立读取纯公开榜单，不依赖 B6。默认微信装配没有此传输，仍不启用榜单；已存在的有会话榜单、本人标记、匿名比较与所有写入不变。本轮不签生产或完整 C1/C3/C4。

## 固定输入与合同

- 前端 HEAD `fc3b7d77071c1aceab2bb24dc380f8c2d28c29c0`；开工时 547 个路径与已核 C1 页面树 `293021123ccc1e35313611c76958379d35da4eb8` 逐字一致。[原页面报告](c1-page-wiring-verification.md)的 `candidate.patch` 散列 `7b1be39600d30f1ab7c4648fb21da216459bb681b2cc1b49ac9ce62e05f41ae6` 匹配，开工时反向应用检查通过。旧补丁、日志和构建产物不覆盖。
- 目标采用冻结 C1 A2F `add-mini-program-experience` 的 `specs/speed-test-ranking/spec.md`（支持游客、公开投影、分页重验和失败不冒充空榜），及同变更 `cloud-delivery.md` 的双端 HTTP 表（可不带 Authorization 的榜单 GET、`limit/cursor/visibleIds`）。前端主树活动旧源中的 `ranking.list` 和微信云会话仍是旧交付证据，未改规格，也不作为目标合同。
- Miniapp Hub 固定 HEAD `f024ee442cf089d88711bac5c6085c762e6838b8`、受控组合 SHA-256 `f75fa0f49032f18a1de8a10ba179b9b7cc12384e501ea8037633ef992e290a9d`，按恢复报告算法核对。复用 `docs/miniapps/precision-speed/score-review-recovery.md` 和原 C1 `c1-public-read-loopback-verification.md`：原 11 次真实榜单 GET、1 次游标隔离见证，9 张表关键读前后不变，验证首屏水位、失效 ID 重验和空榜／故障分离。这些是原组合证据，不是本轮真实 HTTP；未重跑 Cargo、PG 或回环。

## 接线与观察

实际 `pages/ranking/index.vue` 已消费 `speedTestPublicRead.board` 的 `open`、`more` 等方法。现有 `speed-test-runtime.ts` 仍调用 `createWechatSpeedTestHome`，不传 `controlled`。定向宿主验证调用同一个工厂，显式传入单用途 `anonymousBoard`；此分支复用 `createHubBoard` 缓存、分页和迟到失效，不给控制器接 `current`、`rejectUnauthorized` 或会话订阅，不从有身份请求失败转入匿名，不生成比较控制器。默认单例另经实际导入、模拟编译期环境与原生宿主验证。未执行真实 SFC 生命周期；按钮关联沿用静态闭包断言。

匿名端口发送固定 HTTPS origin／应用下的榜单 GET，应用仅交付 `Accept`、`Cache-Control`，无 body、Bearer、Cookie、兑换码、账号或私有字段。续页只从同端口的已接受页取公开 ID 和 Hub 不透明游标，不解析游标内涵（仅核对冻结 Hub 所用 base64url 字符约束）；Hub 验签及裁决作用域。受控端口承诺手动重定向、无缓存，并回报来自本次请求的响应 URL；要求精确相符，3xx 和错 URL 均失败，不消费 `Location`。本地 2 秒逻辑预算不能代替原生中断或传输保证。严格公开分支拒绝额外字段（包括 `mine:false`）、坏游标及过期／陈旧回执；重复行仍按规格去重，不前进的续页游标拒绝。过期游标 `400` 要求重新刷新；失败可保留仍在期的旧视图，不记作成功空榜。

| 验证                                                          | 实际合成调用计数                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 无 B6；有 B6 且预置已过期凭据（不读取它）                     | 各 2 次 GET（首屏和续页）；B6 传输／存储、原生账号／登录、旧 RPC／对象／存储和写入／比较均 0。 |
| 坏投影、错域、3xx、401、503、过期投影和游标、重复游标、陈旧页 | 14 次 GET，均为显式操作；无二跳、无补发、无身份请求或写入。收尾独立 200 空榜与失败明确分开。   |
| 缺配置／坏作用域；超时、离页、重开及迟到回执                  | 前者 0 GET，后者 3 次 GET；保留已验证新页，过期响应不覆盖。                                    |
| 默认实际单例                                                  | 原候选 GET 1＋节点 8；会话／成绩业务、旧 RPC／对象／旧 token 均 0，原本机行为保持。            |

定向 Node **18/18**，包含 4 个新用例、既有公共读与源码闭包 13 个、默认单例 1 个；应用 `vue-tsc`、五文件 ESLint 和双仓 OpenSpec strict（本工位 6/6、只读 Hub 16/16）均退出 0。Node 26.13.1，使用工位已有独占依赖，禁网沙箱；未重构建或重跑全矩阵。`.tmp/c1-anonymous-board/` 保全本轮命令、退出码、实际计数和可恢复后继补丁；双仓接口、配置、规格状态及 Hub 使用说明无影响。

## 未验门

沿用 Precision Speed `docs/product/b6-wechat-host-evidence.md` 的 2026-12-01 官方资料核对，不另查外网。待用户在获准目标上验证指定微信版本、基础库、renderer 与网络模式下，真实首跳收到的请求**不被原生附加 Cookie 或账号信息**，合法同源及跨源重定向目标到达数为零，弱网、缓存／重试和超时／迟到响应符合已核边界。应用的零敏感头和受控回包 URL 无法证明上述原生行为；文档也未保证原生回调提供最终 URL，不据此直接写生产适配。没有启用真实榜单、比较、本人动作或会话，无真机、IDE、部署或切流。
