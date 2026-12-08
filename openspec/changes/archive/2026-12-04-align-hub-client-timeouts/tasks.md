# Tasks

## 1. 第一轮：把榜单与对比提到 8000ms

- [x] 1.1 `anonymous-board.ts` 的 `REQUEST_TIMEOUT_MS` 5000ms → 8000ms。
- [x] 1.2 `anonymous-comparison.ts` 的 `TIMEOUT_MS` 5000ms → 8000ms。

## 2. 第一轮回归

- [x] 2.1 更新 `tests/ranking-client/anonymous-board.test.ts`：请求 `timeoutMs` 断言改为 8000，按截止推进时钟的用例改为 8000。
- [x] 2.2 `node --test tests/ranking-client/`：榜单与页面用例通过。

## 3. 第一轮文档与门禁

- [x] 3.1 在代码注释里写明「客户端预算必须大于 Hub 天花板」的理由。
- [x] 3.2 `npm run spec`（openspec validate）与 `node --test tests/ranking-client/`。

## 4. 第二轮：对齐 Hub 的 30000ms 天花板

- [x] 4.1 `anonymous-board.ts` 的 `REQUEST_TIMEOUT_MS` 8000ms → 31000ms。
- [x] 4.2 `anonymous-comparison.ts` 的 `TIMEOUT_MS` 8000ms → 31000ms。
- [x] 4.3 `hub-exchange.ts` 的 `DEFAULT_TIMEOUT_MS` 8000ms → 31000ms。
- [x] 4.4 `hub-trusted.ts` 的 `REQUEST_TIMEOUT_MS` 8000ms → 31000ms。
- [x] 4.5 四处注释同步为 Hub 30000ms，写明 31000ms 必须严格大于天花板并留 1 秒余量拿到服务端响应；四处常量各自独立，不抽公共常量。

## 5. 第二轮回归

- [x] 5.1 更新 `tests/ranking-client/anonymous-board.test.ts`：请求 `timeoutMs` 断言改为 31000，按截止推进时钟的用例改为 31000。
- [x] 5.2 `node --test tests/ranking-client/`：榜单与页面用例通过。

## 6. 第二轮门禁

- [x] 6.1 `npm run typecheck` 与 `npm run test`（`node --test tests/`）通过。
- [x] 6.2 用 `grep` 确认四个文件里不再残留旧的数值与旧注释。
- [x] 6.3 `npm run spec` 与 `node --test tests/ranking-client/` 通过。
