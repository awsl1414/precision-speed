# Proposal

## Why

排查本轮四个真机缺陷时，每一次都在「错误信息已经丢失」这一层卡住：

- **候选 503** 日志只有 `missing="evidence_unreadable"`。`candidates.rs:221` 的 `Err(_)` 分支把 `StoreError` 整个吞掉，看不出是数据库故障、还是某一行解码失败。
- **`endpoint_facts` 整表失败**。它用 `.map()` 而不是旁边的 `filter_map`，任何一行坏数据就让整个函数返回 `Err`；而 `StoreError::Inconsistent` 是不带上下文的单元变体，说不出「哪张表、哪个 member_key、解码错在哪」。
- **局域网 IP**。`request()` 把任何宿主失败都 resolve 成 `null`，`errMsg` 直接丢失。页面只能显示「暂不可用」，三种完全不同的失败原因（接口不存在 / 调用失败 / 返回空串）坍缩成一个。
- **公开成绩 INVALID**。`consume()` 有四个 `INVALID` 返回点，全部返回同一个码，无法判断命中了哪个。

这些不是四个独立疏漏，是同一个设计缺陷的四个面：**错误在跨层边界上被降级成布尔或空值，丢失了诊断所需的上下文**。

本轮修复靠人工逐处反查才定位。若不改设计，下一个同类缺陷仍会以同样的方式卡住排查。

## What Changes

- **确立错误可诊断性原则**：错误跨层时 MUST 保留「发生了什么、在哪里、涉及哪个对象」三类信息。允许静默的场合 MUST 在代码里写明理由，不能靠省略。
- **Hub 侧**：承载上下文的错误变体（表名、member_key、来源错误）替换不带上下文的单元变体；诊断路径（`report_unavailable` 之类）MUST NOT 吞掉底层原因。
- **行级隔离**：批量读取一行坏数据 MUST 只影响该行，MUST NOT 让整批读取失败。跳过坏行 MUST 留下带 `member_key` 的 warn。
- **小程序侧**：适配层 MUST 把宿主回执的 `errMsg` 向上传递，MUST NOT 在包装处塌成 `null`；失败分类 MUST 可区分，MUST NOT 让不同的失败原因共用一个返回值。
- **诊断开关**：只在构建时开启，默认关闭；正式包不留调试输出。

## Capabilities

### New Capabilities

- `diagnosable-errors`：错误跨层传递时保留诊断上下文，以及静默的准入条件与记录方式。

### Modified Capabilities

无。

## Impact

- Hub：`src/miniapps/precision_speed/catalog/{health,publication_facts,publication_snapshot}.rs`、`src/miniapps/precision_speed/candidates.rs`，以及 `StoreError` 及其使用方。
- 小程序：`src/platform/wechat/{network,network-diagnostics}.ts`、`src/features/network-info/*`、`src/features/history/publication.ts`、`src/features/ranking/anonymous-comparison.ts`。
- 测试：两仓各自的错误路径用例。
- 文档：`docs/` 下的排障入口与 `src/features/*/README.md` 的错误语义说明。

## 不在本次范围

不重写全部 610 处 `Err(_)` 与 125 处 `catch`。本变更只建立规则、修可诊断性缺失最严重的路径，并把规则写成可检查的文档，后续按规则增量收敛。
