# Tasks

## 1. 安装解析补丁

- [x] 1.1 扩充 `weapp-ide-cli@6.4.7` 的 Linux 安装解析，保留所选 CLI、相邻布局和其他平台逻辑；用本机 `pnpm wv ide devtools list --json` 验证系统入口可识别，用回归测试覆盖直接入口、软链接、同一安装 ID，以及缺失或不匹配资源时拒绝识别。
- [x] 1.2 为已识别的社区版安装确定实际 Electron 用户目录，保留宿主和端口归属校验；通过回归测试验证默认、空值和自定义 `XDG_CONFIG_HOME` 以及不匹配的监听进程仍被拒绝。
- [x] 1.3 将变更合并到现有补丁并同步 `pnpm-lock.yaml`，确认原有端口等待改动仍在；运行 `pnpm install --frozen-lockfile` 并确认补丁能重新应用。更新 `README.md` 的 Linux 补丁说明，以现有全局 `cliPath` 验证文档中的静态检查命令。

## 2. 集成验收

- [x] 2.1 运行 `pnpm build` 和 `pnpm spec`，确认构建和规范检查通过。
- [x] 2.2 确认真实微信开发者工具已登录且服务端口已开启后，使用原 `/usr/bin/wechat-devtools-cli` 配置运行 `pnpm dev:open`，验证不再触发安装识别错误并成功打开项目。若 IDE 不满足前置条件，明确记录阻塞状态。

验收状态：`pnpm open` 使用原 `/usr/bin/wechat-devtools-cli` 配置打开项目成功；随后 `pnpm wv ide doctor --json` 返回 `automator: ok`、`tool: ok`、`login: true`，确认真实 IDE 已完成打开和 automator 会话。软件包 `2.02.2609250_2-2` 把 `bin/wechat-devtools` 改为指向 `/usr/bin` 的软链接后，启动依赖校验曾误判为跨安装，已按「启动依赖只校验存在且可执行」修正并补充回归用例。

## Workflow follow-up

- 验证完成后归档变更，并运行 `pnpm spec` 校验归档后的规范。
