# Tasks

## 1. 按钮文字居中统一

- [ ] 1.1 在 `src/styles/theme.wxss` 增加共用按钮对齐规则（覆盖原生 `button` 的 `text-align`、`line-height` 与内边距），让新按钮默认居中。
- [ ] 1.2 删除各处零散补偿：`src/features/community/read.wxss` 的 `.community-primary` / `.community-more` 里仅用于对齐的 `text-align`、`width: fit-content` 与 margin 技巧；确认删除后视觉不变。
- [ ] 1.3 巡检所有 `<button`：`rg -n '<button' src/ | wc -l`，逐个确认命中共用规则或有显式理由。
- [ ] 1.4 用例：渲染首页、排行、社区、发帖页，断言按钮计算样式为居中（可通过编译产物断言类名下存在 `text-align: center`）。

## 2. 头部标题与右侧动作

- [ ] 2.1 `src/components/AppHeader.vue`：`.app-header__title` 去掉 `flex: 1`，改为 `flex: 1 1 auto; min-width: 0` 保留，但增加 `white-space: nowrap; overflow: hidden; text-overflow: ellipsis`，并去掉 `overflow-wrap: anywhere`（它是竖排的直接原因）。
- [ ] 2.2 `.app-header__actions` 改为 `flex: none; white-space: nowrap`，确保动作不被压缩。
- [ ] 2.3 用例：编译产物中断言 `.app-header__title` 不含 `overflow-wrap: anywhere`，含 `text-overflow: ellipsis`。
- [ ] 2.4 真机/开发者工具对照发帖页截图复核：标题单行、右侧「我的发帖」为常规按钮尺寸。

## 3. 排行撤回按钮右移

- [ ] 3.1 `src/pages/ranking/index.vue`：`ranking-row__head` 改为左侧分组（时间 + byline + 截止）与右侧分组（撤回按钮）两端对齐。
- [ ] 3.2 `row.own` 为假时不渲染按钮，但右侧分组保留占位，避免他人行内容错位。
- [ ] 3.3 用例：编译产物断言撤回按钮位于右侧容器；`own === false` 时该容器为空。

## 4. 公开入口常驻

- [ ] 4.1 `src/features/speed-test/home/v1-view.ts` 的 `resultFeedback`：成功态下**总是**给出 `canOpenPublicPreview: true`；有保存回执时同时给 `resultId`。
- [ ] 4.2 `src/features/speed-test/ui/result-feedback.ts`：`resultId` 保持可选；新增 `needsSave` 语义或复用 `resultId` 缺失表示「未保存」。
- [ ] 4.3 `SpeedTestCard.vue`：公开按钮去掉 `&& feedback.resultId` 条件；文案在无 `resultId` 时仍为「公开成绩」。
- [ ] 4.4 `src/pages/index/index.vue` 的 `openPublicPreview`：无 `resultId` 时先触发登录；登录成功后若仍无回执，提示「需要先保存成绩」。
- [ ] 4.5 登录复用 `src/features/identity/` 的既有入口，不新造登录流程。
- [ ] 4.6 用例：成功态无回执时有按钮；点击走登录分支；取消登录后读数不丢。

## 5. 不展示节点

- [ ] 5.1 `SpeedTestCard.vue` 的 `resultMetadata`：移除 `· ${nodeLabel}`，保留日期、时间与网络类型。
- [ ] 5.2 历史列表与详情：移除节点展示（本机记录保留字段但不渲染）。
- [ ] 5.3 排行记录：确认不展示节点；若模板中有则移除。
- [ ] 5.4 社区成绩附件：确认不展示节点。
- [ ] 5.5 **不删除数据字段**：`nodeId` / `nodeLabel` 仍随成绩提交给 Hub，参与比较口径。用例断言提交体仍含节点标识。
- [ ] 5.6 用例：`rg -n "nodeLabel" src/ | grep -v '\.ts:'` 在模板文件中无命中。

## 6. Figma 同步

- [ ] 6.1 用 `figma_get_status({ probe: true })` 核对 Desktop Bridge 与目标文件 `h5kEfXMxmHn6mYVNgOKEPl`。
- [ ] 6.2 发帖页头部修正后的布局（标题单行 + 右侧常规按钮）同步到 Figma；若原型中该页缺失，补齐。
- [ ] 6.3 排行本人记录行（撤回按钮在右）同步到 Figma。
- [ ] 6.4 测速结果区的「公开成绩」按钮常驻形态同步到 Figma。
- [ ] 6.5 交付说明列出改了哪些节点（node id + 名称），供协调方复核。

## 7. 文档

- [ ] 7.1 更新 `docs/product/precision-speed.md`：结果字段表移除「测速节点」行；「公开、撤回和过期」改为入口常驻并说明登录时机。
- [ ] 7.2 更新 `openspec/changes/refine-ui-controls/specs/precision-speed-interface/spec.md`（本变更内）。
- [ ] 7.3 在 `docs/product/precision-speed.md` 的界面约定处指向 Figma 文件，声明 Figma 为唯一原型。
