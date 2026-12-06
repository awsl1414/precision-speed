# Design

## Context

动机与四处具体证据见 `proposal.md`。这里记录影响实现选择的现状。

**Hub 侧。** `StoreError`（`catalog/publication_facts.rs:196`）的 `Inconsistent` 与 `InvalidInput` 是不带字段的单元变体。全仓 `Err(_)` / `map_err(|_|` 约 610 处，多数在可选能力与 Webhook 兜底路径上，属于合理静默。真正需要改的是三类：

1. 诊断入口吞原因（`candidates.rs:221`）
2. 批量读取整表失败（`health.rs:377` 的 `endpoint_facts` 用 `.map()`，而相邻的 `evidence_rows` 用 `filter_map`）
3. 错误变体不带位置

**小程序侧。** `request()`（`platform/wechat/network.ts:33`）把所有 fail resolve 成 `null`。`readLocalIp` 刚被改造成四态（`unsupported`/`failed`/`empty`/`available`），是正确方向的样板，但同类包装还有多处。

`publication.ts` 的 `consume()` 有四个 `INVALID` 返回点共用一个码，`preparePublish` 另有四个 `INVALID` 条件。

## Goals / Non-Goals

**Goals**

- 建立可检查的规则，而不是逐个补丁
- 修可诊断性缺失最严重的三条路径（候选诊断、批量读取、宿主回执）
- 让后续同类问题不需要回到代码逐处反查

**Non-Goals**

- 不改全部 610 处 `Err(_)` 与 125 处 `catch`。多数静默是对的，全改会引入噪声且风险高
- 不改错误类型体系（不引入新框架、新 crate）
- 不改用户可见文案

## Decisions

### 决策 1：只给「需要排查」的错误加字段，不给所有变体

全量加字段会让 610 处调用点全部改动，且很多静默路径本来就不该被观察。

判据：**这个失败出现时，是否需要人工介入才能解决？**

- 需要 → 必须携带上下文
- 不需要（清理、可选能力降级、重复上报）→ 保持静默，但写明理由

按此判据，本轮改三类：诊断入口、批量读取、宿主回执包装。

### 决策 2：行级隔离统一用「跳过 + warn」，不引入部分失败类型

`filter_map` 加一条 warn 已经够用，且与本仓既有做法一致（`evidence_rows` 已经是这样）。不引入 `Vec<Result<T>>` 之类的部分成功类型——调用方几乎都只想拿能用的那部分。

代价：调用方无法区分「表为空」与「全行损坏」。为此给读取器返回一个计数（或让 warn 频率可观察），而不是改返回类型。

### 决策 3：诊断分支保留底层错误，用 `#[source]` 链

`StoreError::Inconsistent` 拆成携带上下文的变体，例如记录表名与键。数据库错误已经通过 `#[from] DbErr` 保留链条，沿用同一机制。

备选：统一成 `String` 消息。缺点是不能按类别分支处理，也无法在测试里断言具体变体。放弃。

### 决策 4：小程序包装层「不降级»,由调用方决定怎么用

`request()` 现在直接 resolve `null`，把判断责任推给了每个调用点。改为返回区分过的结果类型，调用点显式处理。

这样改动面大一些，但符合「错误不在边界上被降级」的原则。已改造的 `readLocalIp` 是样板。

### 决策 5：规则写进项目文档，不只写在 OpenSpec

OpenSpec 是变更记录，归档后不常被翻。规则要落到：

- Hub：`src/miniapps/precision_speed/catalog/README.md` 或等价位置
- 小程序：`.rulesync/rules/` 下的代码约定，经 `pnpm rulesync` 生成

理由：这是长期的编码约束，不是一次性变更。

## Risks / Trade-offs

- **改动面失控** → 严格限定在三条路径 + 规则文档。其余路径留给后续增量。
- **warn 刷屏** → 行级隔离若遇常驻坏行，每次读都 warn。需加频率限制或只在变化时记（参考 `candidates.rs` 的 `UNAVAILABLE_REPORT_INTERVAL`）。
- **测试断言变脆弱** → 错误变体加字段后，既有 `assert!(err.to_string().contains(...))` 类断言会受影响。优先改成断言变体而非文案。
- **规则被绕过** → 没有 lint 强制。靠 code review 与文档。若后续发现反复违反，再考虑加 lint 规则。

## Migration Plan

分三步，互不阻塞：

1. Hub 侧：`endpoint_facts` 行级隔离 + `candidates.rs` 诊断保留原因。这两条直接修当前故障。
2. 小程序侧：宿主回执包装统一为四态。
3. 文档：两仓的规则落盘。

回滚：每步独立，可单独回退。

## Open Questions

无。三条路径的改法与判据都已确定，剩余细节留给实现。
