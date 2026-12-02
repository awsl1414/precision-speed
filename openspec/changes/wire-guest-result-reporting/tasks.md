# Tasks

## 1. 成绩出口的游客档位

- [x] 1.1 `results-port.ts` 的 `scopedResultsRequest` 按 `kind` 分档：成员走成员范围策略，
      游客按最小权限只放行 `save` / `receipt`。
- [x] 1.2 `HubResultsPort` 新增可选 `requestAsGuest(token, request)`；`hub/index.ts` 实现为
      只在 `guest` 快照下出站、最终绑定 `Authorization: PrecisionGuest`、401 原样交回调用方。
- [x] 1.3 游客令牌形状校验（无不透明串之外的字符），避免头注入。

## 2. 上报端口的游客路径

- [x] 2.1 端口实例内缓存游客凭证（不落盘、不进会话内核）：首次需要时签发一次，
      并发调用共用同一次签发。
- [x] 2.2 授权按快照档位合成：成员仍是唯一 Bearer，游客用凭证到期时刻，`unavailable` 不上报。
- [x] 2.3 失败语义：404/501 降级且不再重试；429 按 `Retry-After` 退避；401 重签一次并只重发一次；
      重签只换令牌、不换授权纪元。
- [x] 2.4 组合方的显式「本轮没有成员会话」决定经 `confirmGuestRound` 注入，端口不自行把
      `unavailable` 当成游客。

## 3. 装配

- [x] 3.1 `hub-trusted.ts` 复用同一份宿主出口作为匿名签发传输，并把 `guest` 来源交给上报端口。
- [x] 3.2 `speed-test-runtime.ts` 无需改动：游客来源随既有 `reporting` 装配一起注入。

## 4. 验证

- [x] 4.1 新增 `tests/result-reporting/reporting-port-guest.test.ts`（G01–G07）：签发与缓存、
      401 重签一次、404 降级、429 退避、退出后按游客上报、成员回归、经原轮模块保存成功且
      `intent:"auto"`。
- [x] 4.2 扩写 `tests/hub-trusted/results-port.test.ts`：游客档位只在 `guest` 快照出站、
      绑定 `PrecisionGuest`、401 不关闭会话、发布与认领被拒、非法令牌不出站。
- [x] 4.3 `pnpm typecheck`、`pnpm build`、`node --test tests/`（651 → 659 tests，
      636 → 644 pass，14 个旧云/夹具失败集合不变）、`pnpm spec`。

## 5. 残留

- [ ] 5.1 游客首轮在凭证签发完成前仍只存本机（授权读取是同步的，签发是异步的）；签发后退避与缓存
      让后续轮次正常上报。若要让首轮也不落地，需要把起测授权改成异步，属成绩核心契约变更。
- [ ] 5.2 真机复验：未登录起测后 Hub 实际落一行游客成绩、签发 404 时退回本机、429 时按
      `Retry-After` 退避。
