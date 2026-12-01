# Hub 选站 C1 受控验收（旧 HTTP 装配历史）

本页保留旧提交的证据，列出的用例、命令及产物以该时的装配为准。现行 [V1 首页接线及验证](../../src/platform/speed-test/README.md) 不沿用旧三 HTTP 样本。

客户端基线 `675aaac`；Hub 候选契约基线 `68ab7ae`，设计与派工对齐 `144fad6`。本次只使用合成 JSON、假时钟、请求任务替身和编译后首页，不连接 Hub 或节点、不查真实账号。`ACCEPTANCE.md` 保留旧装配的验收历史，不作为 Hub 发布证据。

## 执行结果

| 检查                                                                                                                                                                                                                                                                         | 结果                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `node --test tests/speed-test*/*.test.ts tests/network-info/*.test.ts tests/history/*.test.ts tests/speed-units/*.test.ts`                                                                                                                                                   | 95 通过、0 失败。                                                                                                                                            |
| `pnpm typecheck`                                                                                                                                                                                                                                                             | 通过。                                                                                                                                                       |
| `pnpm spec`                                                                                                                                                                                                                                                                  | 严格校验 5 通过、0 失败，未勾选任务。                                                                                                                        |
| `pnpm exec eslint src/features/speed-test src/platform/speed-test src/platform/wechat/speed-test-runtime.ts src/platform/wechat/network.ts src/pages/index/index.vue tests/speed-test tests/speed-test-http tests/speed-test-home tests/network-info/wechat-network.test.ts` | 通过；第三方插件仍输出现有样式规则弃用提示，未改 lint 配置。                                                                                                 |
| C1 的两条 `pnpm build --outDir …`                                                                                                                                                                                                                                            | 空配置与合成配置均通过，主包约 1.22 MB。两个产物均生成首页；只在合成构建找到合成 Hub 地址，包内无旧 UAPI 域名或旧清单配置入口。构建后未启动 IDE 或网络测试。 |
| `git diff --check`                                                                                                                                                                                                                                                           | 通过。                                                                                                                                                       |

## 替身证据

- `release-runtime.test.ts`：导入运行时、缺配置、已知离线零请求；重复点击共用同轮，用户本轮选择才附归属参数；匿名 GET 无业务数据和认证头。普通探测三条共享 1.2 秒，弱网前两条共享 2 秒；最快成功和同耗时的 Hub 顺序分别验证。四个吞吐样本均直连选中节点，断言每次 URL、原始上传字节及精确回执，三个正式 HTTP 样本验证中位数。验证方向总计 6 秒、预算受限短窗、部分失败、探测全部落选、重试重新取候选。取消、离线、同类型宿主事件和退后台会解绑并中止，迟到回执不推进。Hub 结果没有本机历史写入，原值保留。
- `hub-candidates.test.ts`：核对固定七字段和信封、句柄、重复/不合规 URL、响应大小、UTF-8 JSON、超时和重定向拒绝分支；覆盖 `404`、`422`、`429`、`503` 映射，`Retry-After` 等待期无请求，结束后需主动重试。无长度头时只能在宿主交付正文后检查实际 16 KiB 上限；有超额长度头时立即中止。未放宽节点的确长校验。
- `rendered-start.test.ts`：编译后首页首次进入零选站请求；连接确认不闪现测量；动效启停回归；点按普通与按归属发起不同 URL；前台切页保留轮次、取消后停止。首页结果不调用排行或身份逻辑。
- `wechat-network.test.ts`：测速专用订阅不调用 Wi-Fi/局域网信息；处理同类型宿主事件，旧快照不能覆盖更新、更换时中止并解绑。原摘要和详情仍独立沿用 Wi-Fi 信号显示路径；详情自查点按、测速期间暂停和结束后恢复及复制有回归。

## 首页连点回归（`fc3b7d7` 基线）

原 30 fps 录像第 129、230 帧从「测速服务暂不可用」切到「正在查找测速节点」再恢复。缺配置与 Hub 404 都映射为 `unconfigured`，仅凭录像不能区分请求来源；503 则映射为 `no-node`。旧会话在有效候选抵达前就公布选点进度，首页随即切到仪表；仅将发布延后 300 ms 的方案仍可在第 333 ms 收到 404/503 时产生闪帧。`rendered-start.test.ts` 在根修复前确定性复现了后者的 `running:connecting:searching` 投影。

根修复后，未确认候选时首页保留原卡，较长等待只在卡内显示连接提示与原有取消动作，合法候选触发直连探测时才切仪表。首页 400 ms 点按门控只处理回执后的紧邻点按，不负责渲染、不补发。编译产物测试覆盖快失败、333 ms 的 404/503、无配置和离线零候选请求、长等待及在途取消、稍后主动重试、前台切页、合法候选和正式测量、单环 reduced-motion。上述 `node --test` 命令 97 项通过（含完整上下行和限流）；目标 ESLint、Stylelint、`pnpm typecheck`、`pnpm spec`（7 项）、隔离微信构建及 `git diff --check` 通过。

- **隔离导入：** 微信 IDE 选择「导入项目」，项目目录填 `.tmp/speed-home-rootfix-empty-nMCOOa` 的绝对路径而非 `dist`，沿用授权 AppID、基础库 3.13.2，点「普通编译」进入 `pages/index/index`。也可从仓库根运行 `pnpm exec wv open "$PWD/.tmp/speed-home-rootfix-empty-nMCOOa" --non-interactive --login-retry never --no-open-recovery --no-mcp`。默认 `dist` 与仓库项目配置未覆盖。构建完成时间 UTC `2026-11-29T19:46:24Z`，`ARTIFACT.sha256` 的 SHA-256 为 `d575086570824931ea7219785fd58dcf2beaac6ab7f7aa8d5244a30b2b231b6f`，在隔离目录用 `shasum -c IDENTITY.sha256 && shasum -c ARTIFACT.sha256` 核验；该目录另有构建环境、HEAD、源码补丁及构建日志。编译产物的 Hub origin、app、云环境及公网自查输入均为空。
- **微信宿主：** `wv ide doctor` 初次连接超时，登录和端口可用；用项目 CLI 打开隔离项目后，`wv screenshot` 成功，DevTools 2.02.2609250 / 3.13.2、iPhone 17、WebView / glass-easel。早期仅延时的空配置产物跑过一次开始和 24 次高速重测，终态均为配置不可用，24 次重测只新增 8 轮；它不能代替慢候选检查。最终版本在同一 IDE 使用 `.tmp/speed-home-rootfix-fixture-CkKwGF` 的内存适配器，候选 URL 仅作匹配，不调用 `wx.request`，云环境为空。`fixture-host-taps.json` 记录 24 次正常控件 tap 加后续重试及取消；前 24 次开启 6 轮，取消前共回执 5 个 404 和 4 个 503，第 10 次延迟 1500 ms 的请求在回执前中止。`fixture-host.mov` 记录 1008 帧（约 53 fps，>33.34 ms 的采样间隙只发生在录制首 0.24 秒），逐帧检查按钮图标区域未消失，等待截图和宿主数据均显示原卡及取消，未观测到任一采样帧切为仪表。单独启动旧延时版的宿主对照超时，延时边界的旧版证据来自编译替身。宿主 tap 为 DevTools 模拟器控件事件，不等同物理手指按压；原生按压和真机仍留待手动验收，未修改 hover。

## 2026-11-29 UTC：移除首页冷却与候选展示计时

本轮保留在途单飞、封存、业务截止和协议限流。连接确认仍显示原卡；开始取候选后原卡内即提示连接并允许取消（包括从成功结果重测），有适用候选、开始探测才切仪表。上节的 400 ms 和相关点按计数仅属于旧产物。本轮允许终态渲染后的下一次主动点击立即起轮，不按整个连点序列去重。

- **自动回归：** 改实现前用同一套微信编译产物替身运行新增重试断言，已渲染终态、同一假时钟重试时连接读取仍为 1 次（应为 2 次，见 `baseline.log`）。改后，`node --test tests/speed-test*/*.test.ts tests/network-info/*.test.ts tests/history/*.test.ts tests/speed-units/*.test.ts tests/advertising/*.test.ts` 共 130 项通过；`pnpm typecheck`、目标 ESLint/Stylelint、`pnpm spec`（7 项）、两份隔离微信构建和 `git diff --check` 均通过。编译用例直接分发事件绕过原生禁用，另外核对 WXML 三入口绑定和真实忙状态；覆盖同钟重试、无配置/离线零请求、0/30/299/300/333/1999 ms 的候选失败及 2000 ms 超时、合法候选及双向测量、从结果重测保留原卡、取消后迟到 200/429、Retry-After 无自动请求、前台切页、单位弹层、律动以及广告抑制。宿主断网、切网、后台封存、公网自查、历史不写入由相邻替身用例验证。
- **隔离包：** 在微信 IDE 导入 `.tmp/speed-home-semantic-evidence/empty` 或 `.tmp/speed-home-semantic-evidence/fixture` 的绝对路径，项目根下 `miniprogramRoot: dist/`，用「普通编译」进入 `pages/index/index`。默认 dist 未覆盖。HEAD `fc3b7d77071c1aceab2bb24dc380f8c2d28c29c0`，测速源码 diff SHA-256 `88f7bbd719ac00d685a7220ee47ab83e9bda0bc04bdf5b0b73fb8bf2a2620829`。空配置与内存样本的 `ARTIFACT.sha256` 自身 SHA-256 分别为 `ee65846cd3b7188b2f885c2d86118575b0fd55ade776e10e04c92168ad30b163`、`ad04a4aad3954715b0e851444e1b80191c16c98fcce5d25ec23be3da16ab3910`。宿主前后均校验 `shasum -c IDENTITY.sha256 && shasum -c ARTIFACT.sha256`。各根保存构建日志、环境、锁文件和源码补丁指纹；样本仅在产物中替换请求桥，以内存返回配置域名的候选及节点字节，不调用实际微信网络，公网自查、广告和云环境输入为空。
- **宿主：** DevTools 2.02.2609250、基础库 3.13.2、iPhone 17（402×874）、WebView。只打开新隔离项目；两包均在正常首页用模拟器按钮操作，`host-events.json` 记录页面、轮次、tap 和样本回执（重复 console 投递按日志元组去重）。空配置两轮均不可用，读到第一轮终态后 4 ms 即再次点按。内存样本的 30 ms 404、333 ms 503、1500 ms 404 和 2 s 超时都未进入仪表；轮 3 等待时交错点普通/归属入口，仍为同一个轮次、一个不带归属参数的候选请求。首个 404 终态读取后 17 ms 点按并发出第二轮；轮 5 只有合法回执才进入选点并完成上下行；轮 6 重测仍显示轮 5 的结果、等待提示和取消，点按取消后只有一次 abort，无回执。
- **连续帧：** 两根的 `host.mov`、`pts.csv` 和 `frames.json` 对照事件记录；`before.png` 与 `terminal.png` 为 `wv screenshot`，等待/结果等待帧另从录像提取。空配置 215 个解码帧，待测按钮三角 ROI 始终同位；样本 745 个解码帧，同一 ROI 仅在合法选点进入到结果结束期间（PTS 5.418–7.600 秒）不存在，所有待测帧的图标坐标未偏移。样本唯一超过 34 ms 的采样间隔是启动后的 0.193 秒（50 ms），在首次 tap 前；空配置无该间隔。原生禁用造成预期的局部颜色变化，未观测到由此引起的整卡切换或待测按钮位移，未额外覆盖宿主样式。该录像只支持本次模拟器和采样窗口内的结论，不替代真机按压、震感、其它视口或真实节点发布签收。

## 未验证

- Hub H3 尚未交付；未执行两端 HTTP/Bruno/OpenAPI 合同联调。需验证真实 Hub 错误体、响应头、缓存及限流，并核对目标微信宿主能否在请求结束前发现超额响应、是否遵守手动跳转，受控 302 目的端必须零命中。
- 未验证 iOS/Android 微信、实际基础库和 renderer、Wi-Fi/蜂窝、同类型 Wi-Fi 切换漏报、网络开销与取消尾量；无逐节点免费许可、合法域名、真实固定协议和跨运营商或地域两条节点签收。替身不代表发布证据，保持默认关闭。
