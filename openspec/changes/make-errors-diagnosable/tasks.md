# Tasks

## 1. Hub：批量读取行级隔离

- [ ] 1.1 `catalog/health.rs` 的 `endpoint_facts` 从 `.map()` 改为 `filter_map` + warn：坏行跳过并记录 `member_key` 与解码原因，不再让整表返回 `Err`。验证：新增用例造一行坏数据，断言其余行照常返回且产生一条带 key 的 warn。
- [ ] 1.2 同一模块内其它批量读取器统一采用行级隔离（已用 `filter_map` 的保持）。验证：`rg -n "serde_json::from_value" src/miniapps/precision_speed/catalog/` 的每个调用点都能说明是行级隔离还是整表失败，且整表失败有理由。
- [ ] 1.3 区分「表为空」与「全行损坏」：读取器返回读取计数或让 warn 可观察，调用方不把两者混为同一个结论。验证：用例分别造空表与全坏行，断言两者可区分。

## 2. Hub：诊断路径保留原因

- [ ] 2.1 `candidates.rs:221` 的 `Err(_)` 分支记录底层错误（用 `#[source]` 链或等价方式），不再只留 `missing="evidence_unreadable"`。验证：用例断言诊断日志含具体失败类别。
- [ ] 2.2 `StoreError::Inconsistent` 等承载排查语义的单元变体改为携带上下文（表名、键、来源）。验证：`cargo test --lib` 通过；既有断言改为断言变体而非文案。
- [ ] 2.3 排查全仓 `src/miniapps/precision_speed/` 下其余 `Err(_)`，只改「需要人工介入才能解决」的，其余补一行注释说明为何可静默。验证：该目录下每个 `Err(_)` 都有变体携带上下文或有静默理由注释。

## 3. 小程序：宿主回执四态

- [ ] 3.1 把 `platform/wechat/network.ts` 的 `readLocalIp` 做法推广到同类包装：区分「能力不存在 / 调用失败（保留原始 errMsg）/ 返回空值 / 成功」，不在包装处塌成 `null`。验证：每个改造过的包装都有四态用例。
- [ ] 3.2 `features/network-info` 的失败态映射到用户可见结论时，区分「设备不支持」与「读取失败」。验证：页面级用例断言两种结论文案不同。
- [ ] 3.3 核对 `publication.ts` 的 `INVALID` 四个返回点是否可区分；若不可区分，至少让诊断日志能指出命中了哪个条件。验证：用例覆盖四个分支并能识别。

## 4. 规则落盘

- [ ] 4.1 在 Hub 仓写错误处理规则（诊断入口不吞原因、批量读取行级隔离、静默需注理由），附本轮的四个实例。验证：文档存在且给出可检查的判据。
- [ ] 4.2 在小程序仓 `.rulesync/rules/` 加对应规则并经 `pnpm rulesync` 生成。验证：`pnpm rulesync:check` 通过。
- [ ] 4.3 更新 `docs/` 下的排障入口，说明诊断开关与日志位置。验证：从文档能查到「候选 503 怎么定位」「局域网 IP 读不到怎么定位」。

## Workflow follow-up

- 四个变更（本变更 + 三个缺陷修复）全部验收后统一归档。
