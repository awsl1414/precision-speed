# Proposal

## Why

游客首轮必然上报失败，用户看到的是「游客凭证还在签发中，这一轮没能上报。下一轮起会正常上报」。
根因不在文案，而在 `original-round.ts` 的起测捕获：它把两件性质完全不同的事压进了同一个同步调用点。

| 概念                                                        | 性质                     | 正确时机       |
| ----------------------------------------------------------- | ------------------------ | -------------- |
| 身份绑定：这轮属于谁（部署、API 目标、应用、主体类型与 ID） | 不可变；中途换号必须作废 | 测速开始时捕获 |
| 凭证可用性：手上有没有 token 可以出站                       | 瞬态；可以稍后到达       | 提交时解析     |

`startRound()` 里 `capture()` 返回 `undefined` 时本轮定型为 `local-only`，不再重试；端口在无凭证时
发起异步签发后立刻返回 `guest-pending`。签发通常几百毫秒就完成，但没有任何人回来用它。于是「身份还没定」
与「凭证还没到手」被塌成同一个结果，冷启动的第一轮（以及凭证缓存丢失后的第一轮）必然失败。

窗口缩小（提前签发、页面预热）不是修设计：凭证缓存不落盘，页面重载或端口实例重建后窗口会重新打开。

## What Changes

- 上报端口拆成两个入口：`readBinding()` 在起测时只捕获身份绑定（不含凭证），`resolveCredential(binding, deadlineMs)`
  在提交时按同一份绑定解析凭证。成员现取会话凭据；游客缺令牌时在这里等签发。
- 等待签发有明确上限：`min(本轮窗口剩余, HUB_REQUEST_TIMEOUT_MS)`。测速启动**从不**等待签发。
- `guest-pending` 从失败分类中删除。凭证在提交时才解析，所以「签发中」只是提交阶段的中间态，不再是本轮结果；
  签发失败、限流与超时归入新的 `guest-credential`，文案说明是凭证没能签发，而不是「还在签发中」。
- `ReportingScope` 的两枚引用标记（`credentialInstance` / `continuity`）归入凭证，不进入绑定：
  换凭证不换身份，凭证替换仍由 `invalidateAuthorization()` 的失效广播作废在途轮次。
- 结果区在提交阶段结束后重算一次反馈：失败原因现在可能在提交时才确定，不重算会停在起测时的旧结论上。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- result-reporting：把「起测捕获身份」与「提交解析凭证」拆开，并删除「签发中」这个终态。

## Impact

`src/features/result-reporting/{contracts,original-round}.ts`、`src/platform/wechat/reporting-port.ts`、
`src/platform/speed-test/{reporting,home-v1}.ts`、`src/pages/index/index.vue`（失败文案）、
`docs/troubleshooting.md`、`src/features/result-reporting/README.md`；测试
`tests/result-reporting/{original-round,reporting-contract,reporting-port,reporting-port-guest,reporting-failure}.test.ts`
与 `tests/speed-test-home/{reporting-dispatch,v1-home}.test.ts`。

不改 Hub 仓，不新增开关，不改会话内核身份语义；`guestBlocked`（路由不存在）与 `guestRetryAtMs`（429 退避）
的语义保持不变。本变更同时消除 `wire-guest-result-reporting` 的残留项 5.1。
