# Hub 选站 C1 受控验收

客户端基线 `675aaac`；Hub 候选契约基线 `68ab7ae`，设计与派工对齐 `144fad6`。本次只使用合成 JSON、假时钟、请求任务替身和编译后首页，不连接 Hub 或节点、不查真实账号。`ACCEPTANCE.md` 保留旧装配的验收历史，不作为 Hub 发布证据。

## 执行结果

| 检查 | 结果 |
| --- | --- |
| `node --test tests/speed-test*/*.test.ts tests/network-info/*.test.ts tests/history/*.test.ts tests/speed-units/*.test.ts` | 95 通过、0 失败。 |
| `pnpm typecheck` | 通过。 |
| `pnpm spec` | 严格校验 5 通过、0 失败，未勾选任务。 |
| `pnpm exec eslint src/features/speed-test src/platform/speed-test src/platform/wechat/speed-test-runtime.ts src/platform/wechat/network.ts src/pages/index/index.vue tests/speed-test tests/speed-test-http tests/speed-test-home tests/network-info/wechat-network.test.ts` | 通过；第三方插件仍输出现有样式规则弃用提示，未改 lint 配置。 |
| C1 的两条 `pnpm build --outDir …` | 空配置与合成配置均通过，主包约 1.22 MB。两个产物均生成首页；只在合成构建找到合成 Hub 地址，包内无旧 UAPI 域名或旧清单配置入口。构建后未启动 IDE 或网络测试。 |
| `git diff --check` | 通过。 |

## 替身证据

- `release-runtime.test.ts`：导入运行时、缺配置、已知离线零请求；重复点击共用同轮，用户本轮选择才附归属参数；匿名 GET 无业务数据和认证头。普通探测三条共享 1.2 秒，弱网前两条共享 2 秒；最快成功和同耗时的 Hub 顺序分别验证。四个吞吐样本均直连选中节点，断言每次 URL、原始上传字节及精确回执，三个正式 HTTP 样本验证中位数。验证方向总计 6 秒、预算受限短窗、部分失败、探测全部落选、重试重新取候选。取消、离线、同类型宿主事件和退后台会解绑并中止，迟到回执不推进。Hub 结果没有本机历史写入，原值保留。
- `hub-candidates.test.ts`：核对固定七字段和信封、句柄、重复/不合规 URL、响应大小、UTF-8 JSON、超时和重定向拒绝分支；覆盖 `404`、`422`、`429`、`503` 映射，`Retry-After` 等待期无请求，结束后需主动重试。无长度头时只能在宿主交付正文后检查实际 16 KiB 上限；有超额长度头时立即中止。未放宽节点的确长校验。
- `rendered-start.test.ts`：编译后首页首次进入零选站请求；连接确认不闪现测量；动效启停回归；点按普通与按归属发起不同 URL；前台切页保留轮次、取消后停止。首页结果不调用排行或身份逻辑。
- `wechat-network.test.ts`：测速专用订阅不调用 Wi-Fi/局域网信息；处理同类型宿主事件，旧快照不能覆盖更新、更换时中止并解绑。原摘要和详情仍独立沿用 Wi-Fi 信号显示路径；详情自查点按、测速期间暂停和结束后恢复及复制有回归。

## 未验证

- Hub H3 尚未交付；未执行两端 HTTP/Bruno/OpenAPI 合同联调。需验证真实 Hub 错误体、响应头、缓存及限流，并核对目标微信宿主能否在请求结束前发现超额响应、是否遵守手动跳转，受控 302 目的端必须零命中。
- 未验证 iOS/Android 微信、实际基础库和 renderer、Wi-Fi/蜂窝、同类型 Wi-Fi 切换漏报、网络开销与取消尾量；无逐节点免费许可、合法域名、真实固定协议和跨运营商或地域两条节点签收。替身不代表发布证据，保持默认关闭。
