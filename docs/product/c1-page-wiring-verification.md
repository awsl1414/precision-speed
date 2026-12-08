# C1 成绩页面接线验收

`PS.SCORE.C1-PAGE.Apply`（`task_c55ec4c1988c`）交付隔离前端候选，未合入或启用。首页、排行和历史详情沿同一个装配入口；成绩页源码的值和类型不再进入旧排行或 CloudBase。默认包仍可匿名选站、测速及管理原本机历史；**不启用新的远端成绩功能**。社区、附件、媒体、举报、维护、旧发布登记与运维未改，整包不是 Hub-only。

## 固定输入

| 输入                                         | 基线                                       | 跟踪补丁＋有序未跟踪摘要的 SHA-256                                 |
| -------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| 前端 `ps-c1-private-results` 修后候选        | `fc3b7d77071c1aceab2bb24dc380f8c2d28c29c0` | `1ee87abf6b75271ad4e5cc8986dfac6257fef92d3aa9ab491a18db6a448f203d` |
| Hub 受控合同 `ps-b4-publication-persistence` | `f024ee442cf089d88711bac5c6085c762e6838b8` | `f75fa0f49032f18a1de8a10ba179b9b7cc12384e501ea8037633ef992e290a9d` |

按 Miniapp Hub `docs/miniapps/precision-speed/score-review-recovery.md` 的算法复算；独立核对 `ps-c1-b3-loopback/target/c1-recovery` 的二进制补丁、NUL 分隔路径、522 个跟踪文件及 38 个未跟踪散列。仅从冻结副本恢复获准的源码和定向测试，没有复制用户主树。复用原四段回环与恢复窄复核（修后 3/3）；本轮不重跑 TCP、Cargo 或 PostgreSQL。两仓对照既有 `add-mini-program-experience` A2F、`add-network-speed-test`、B6 `add-hub-session-client` 及 Hub `add-precision-speed-result-reporting`；Hub 合同、OpenAPI、Bruno、使用及运行状态无变化。原发布规格与新目标分别保留，未变更任务勾选。

## 页面入口与闭锁位置

| 入口           | 实际值链和可用范围                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 首页           | 页面启动 `speedTestHome.start`；`ReportingControls`、`OwnerManagement` 各消费实际单例导出。`speed-test-runtime.ts` 直接调用 `createWechatSpeedTestHome`，用既有 `wx.request` 匿名取候选并直连选中测速站；不新增本机历史。告知、同意／撤回、私传查证和本人列表／逐条确认等接线已在候选中，但真实宿主默认不显示或发起这些操作。两个登录入口使用同一 `signIn`，上报告知跟随 B6 失效，不读取旧 token。 |
| 排行           | `speedTestPublicRead` → `hub-board` / `hub-comparison`，本人标记 → `speedTestOwner.openPublicState`；时间格式化单独成纯模块，未保留 `presentation.ts` 的旧排行类型边。候选中榜单只读，比对独立且须知情后明确发起，不带身份；撤回须核对当前版。真实宿主默认显示榜单未配置，仅「去测速」可用；不虚构空榜、比较资格或本人标记。未授权提示指向测速页，不加载旧登录。                                   |
| 历史列表／详情 | 共用 `speedHistory`，`createSpeedHistoryDetail()` 从同一工厂使用原 `wx` 本机快照。无证关联仅本机确认删除，不读旧 journal，不上传／迁移；本机写失败只重试本机。只有注入确证关联才开启原主体核对和当版撤回；不可核实保留待查，默认不展示登录或撤回按钮。                                                                                                                                             |

首个阻断是实际 `speed-test-runtime.ts` 没有提供受信 `HubHost`，因此 `createScopedHub` 不构造会话；现有匿名 `request.ts` 的 `redirect: 'manual'` 只是调用形状，不是微信宿主不跟随重定向的证据。恢复前须在目标宿主证明单次无重定向／无缓存／无重试的凭据传输、超时与隔离存储，明确换号／不确定时的 B6 失效路径（`/me` 无法检测微信换号），并由授权方核准实际作用域和能力装配。私传／比较还分别需要可信登记、熵和当次资格，私传需要批准的上报告知、同意与留存策略；关联还需要确证来源和生命周期（明确无关联与暂不可核实）。本轮不新增环境键、代理、生产策略或 fallback；没有借运行开关启用远端成绩。旧发布库存与未结清旧动作仍走各自授权与迁移裁决。

## 本地验证

- Node 26.13.1，`node --test tests/private-results/{host,owner-management,public-read}.test.ts tests/private-results/page-closure.test.mjs tests/history/detail.test.ts`（`tests/private-results/` 与 `tests/history/detail.test.ts` 为 `ps-c1-page-wiring` 工位候选产物，未合入本仓）：49/49、无跳过。默认用例只替换页面单例的编译期 env 和微信宿主，导入真实 `speed-test-runtime.ts`；配置存在仍冷启零请求，主动一次候选 GET、8 次节点请求，Hub 会话／成绩请求 0、旧 RPC／对象／旧 token 0/0/0，预置历史不补写；本机删除故障后仅再落盘一次（共 2 次尝试）。同一工厂的受控连接验证 13 次 Hub 形状请求（单次 B6 登录、一次私传 PUT、一次独立确认公开 PUT），候选／节点 9 次，旧 RPC／对象／旧 token 0/0/0。其余定向断言覆盖拒绝、缺配置、换号、撤销、故障和迟到回执无降级／补发，匿名比较显式确认，历史未知不猜关联及确证撤回后仅重试本机。请求数是替身调用，不是真实 HTTP。
- AST 路径闭包（本地值／含类型）：首页 55/57、排行 53/55、历史列表 52/54、详情 46/48；旧业务残边为零。按钮绑定和单例消费另有静态断言。不把源码闭包误作全包没有旧云：构建共享块仍含社区调用的旧协议，社区发帖页仍含旧登记相关代码。
- 同 `dev` 版本、清单及锁定依赖以 APFS 复制到本工位可写树，3,462 个符号链接中无外部指向。禁网沙箱、清空 Hub 及可选公网自查注入下，`wv prepare`、`vue-tsc --noEmit -p .weapp-vite/tsconfig.app.json`、定向 ESLint、`wv build -p weapp --outDir .tmp/c1-page-wiring/dist` 均退出 0。215 个产物文件，主包约 1.27 MB，14 个路由、无分包，四个受查路由都有 JS/JSON/WXML/WXSS。定向 lint 仅见依赖内部的弃用提示；未改工具配置或包外云维护代码。前端严格 OpenSpec 6/6、只读 Hub 16/16；前端对照冻结的 B6／A2F 合同，未覆盖旧源活动规格。`git diff --check` 通过。
- 工位私有 `.tmp/c1-page-wiring/` 保留 `inputs.log`、`environment.log`、命令与退出码、产物检查、从洁净基线可恢复的 `candidate.patch` 和冻结候选后的窄差异 `after-frozen.patch`。两份补丁各自在按路径取出的基线上执行 `git apply --check` 并应用后逐字核对；后者不覆盖冻结候选原有活动任务文本。`restore.log` 记录补丁散列及本工位候选指纹。未使用 Git 真实索引，未提交、推送或修改其他工位。

未验实际微信页面交互、renderer、真机、凭据传输、真实上报／比较资格和关联、生产装配及切流；不签完整 C1、C3 或 C4。
