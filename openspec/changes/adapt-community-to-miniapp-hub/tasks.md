# Tasks

## 1. 社区运行时与身份（C1）

- [ ] 1.1 在现有社区端口注入可选 Hub HTTP、原 CloudBase 路径与可信环境配置；默认、缺配置及不完整 Hub 不提供 Hub 选择，以 F9 验证旧信封、平坦请求、图片域和非社区请求不改道。
- [ ] 1.2 复用平台登录、查询和注销及社区 context，不改全局身份；按 F1 测新码、仅恢复确认、UUID 分区、过期/注销/换号、迟到响应和维护去权，登录期间业务写数与上传数均为零。

## 2. RPC 映射和恢复（C1）

- [ ] 2.1 按 [设计表](design.md) 建逐操作请求/响应数据夹具；验证 20 项及首提/重提两路的 method、path、query、动作头、DTO/错误外壳、字段缺省和时间单位，特别验证 F2/F7 中空页继续、游标重置、旧文字富字段缺省与话题顺序。
- [ ] 2.2 接入同作用域确认快照和结果查证，以 F3/F4/F6 测有图首次 `202`、同键可信 `200 published`、坏回执、旧 CloudBase 校验、版本/原样重提、同键回复/举报/删除、下架及过期/冲突；断言待查不误判且无自动重发。
- [ ] 2.3 保留后端各自的只读查证路径与作用域，在 F8 模拟关闭 Hub、不可读、迟到回包和新 CloudBase 确认，断言 Hub 动作不跨后端重放或共享受保护资源；F7 验证仅合成登记、附件失败保留且不入排行。

## 3. 媒体接缝（C1）

- [ ] 3.1 B3/C1 对照实际签发表单、目标配置、有效期及成功状态后接上传与封存，不放宽旧 CloudBase 约束；用 F5 验证进度、取消、错域、授权过期、封存未知及不丢图降级。合成 `204` 只作为现有接缝夹具。
- [ ] 3.2 以 F5 验证 Hub 字节 GET 独立凭证、公开/本人/案件 scope、下架和撤权、首图与预览、单图故障及临时文件清理；回归旧下载路径和其它图可用，无客户端微信回调。

## 4. 受控验证（C1 候选、V0）

- [ ] 4.1 在客户端根用 Node 24 运行 `node --test tests/community-hub/*.test.ts tests/community-client/*.test.ts tests/community-client-write/*.test.ts tests/community-author-client/*.test.ts tests/community-topic-client/*.test.ts tests/community-media/*.test.ts tests/community-media-wechat/*.test.ts tests/moderation/*.test.ts`，再跑 `pnpm typecheck`、`pnpm lint`、`pnpm build`、严格规格校验及 `git diff --check`；受控和默认配置分别留构建证据，不写真实端点。
- [ ] 4.2 Hub B4 已合入、C1 候选可用后，以 [夹具](contract-fixtures.md) 联跑 Hub 五组回环 Rust/Bruno 和客户端套件，记录两端版本、命令、实际通过/跳过和非零断言数；对照相同样例、权限、回退与旧版兼容后才签收 C1。

## Workflow follow-up

- C0 为单独客户端规划提交，只做 OpenSpec 严格校验、差异和暂存白名单检查；两端样例由协调者复查。不得提前把 B1a、C1 或 V0 标为完成。
- 受控验证、V1 目标云/真机、V2 数据与切换和正式测量登记分开签收；后几项另行授权。保持 CloudBase 默认；运行时验收后按项目规则归档，归档不等于启用。
