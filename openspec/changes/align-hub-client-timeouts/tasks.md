# Tasks

## 1. 代码

- [x] 1.1 `anonymous-board.ts` 的 `REQUEST_TIMEOUT_MS` 5000ms → 8000ms。
- [x] 1.2 `anonymous-comparison.ts` 的 `TIMEOUT_MS` 5000ms → 8000ms。

## 2. 回归

- [x] 2.1 更新 `tests/ranking-client/anonymous-board.test.ts`：请求 `timeoutMs` 断言改为 8000，按截止推进时钟的用例改为 8000。
- [x] 2.2 `node --test tests/ranking-client/`：榜单与页面用例通过。

## 3. 文档与门禁

- [x] 3.1 在代码注释里写明「客户端预算必须大于 Hub 天花板」的理由。
- [x] 3.2 `npm run spec`（openspec validate）与 `node --test tests/ranking-client/`。
