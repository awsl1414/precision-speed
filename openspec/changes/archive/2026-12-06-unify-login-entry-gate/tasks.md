# Tasks

## 1. 文档先行

- [x] 1.1 更新 `docs/product/precision-speed.md`：新增「哪些动作需要登录」与「登录提示的三种说法」，改写使用身份表、登录与返回流程图、发帖和回复流程图，明确浏览与查看详情不需要登录。
- [x] 1.2 更新 `src/features/identity/README.md`：动作目录、执行入口、登录后继续原动作与零额外请求的边界。

## 2. 动作目录与执行入口

- [x] 2.1 `src/features/identity/gate.ts`：动作目录（读/写、`requiresAuth`、提示动作键）、`createIdentityGate` 的 `execute`/`guard` 与 `GateOutcome`。
- [x] 2.2 `src/features/identity/index.ts`：导出动作目录与入口，补 `loginRequirementMessage`/`authFailureMessage` 三态文案。
- [x] 2.3 `src/features/community-author/sources.ts`：闭锁与 Hub 两种装配都暴露同一个入口实例。

## 3. 写路径接入

- [x] 3.1 `src/features/community/hub-write.ts`：`confirm` 的登录校验改为经入口执行，登录成功后继续原动作；不动准备分支。
- [x] 3.2 `src/features/community/write.ts`、`src/features/community-author/draft.ts`：`AUTH_REQUIRED` 与上传鉴权失效改用统一文案。

## 4. 入口拦截

- [x] 4.1 社区列表、话题页、我的发帖的发帖入口：点击时 `guard('community.publishPost')`，通过后再打开发帖页。
- [x] 4.2 帖子详情：写回复、删除、举报入口各自 `guard`，失败时用行内提示而不是静默返回。

## 5. 验证

- [x] 5.1 `tests/identity/gate.test.ts`：动作目录读写属性、已登录零请求与一次执行、未登录弹登录后自动继续、取消、`busy`、网络失败与会话过期两种说法、闭锁身份。
- [x] 5.2 `tests/identity/gate.test.ts` 末组用例与 `tests/community-author/login-gate-write.test.ts`：三态文案互不相同，写模块也用同一份说法。
- [x] 5.3 `node --test tests/`、`pnpm typecheck`、`pnpm lint` 全通过。
- [x] 5.4 交付报告记录真机/IDE 验证状态；本机无微信开发者工具（Linux），缺口如实写进 `REPORT.md`。

## 6. 发帖后内容闪烁

- [x] 6.1 取证：定位写入成功后的渲染路径，记录触发条件与数据变化序列。
- [x] 6.2 给出根因判定与证据（代码路径 + setData 序列或等价日志）。
- [x] 6.3 可修则单独提交；与登录拦截无关时不合并提交。
