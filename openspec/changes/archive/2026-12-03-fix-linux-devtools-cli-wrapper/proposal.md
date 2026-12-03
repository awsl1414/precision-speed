# Proposal

## Why

Arch 社区版微信开发者工具将 `/usr/bin/wechat-devtools-cli` 安装为普通启动脚本，应用资源则位于 `/opt/wechat-devtools-linux`。当前 `weapp-ide-cli` 仅在脚本旁查找资源，导致 `pnpm dev:open` 在构建成功后、执行 CLI 前因无法识别安装而退出。

## What Changes

- 通过现有 pnpm 补丁识别 Arch 社区版的系统启动脚本及安装目录内的 CLI，读取实际应用的版本和渠道，并保留配置的 CLI 作为执行入口。
- 让已识别的社区版安装使用其实际 Electron 用户目录，同时保留现有安装身份与监听进程归属校验。
- 不修改 `/usr/bin`、`/opt` 或用户全局配置，不改变 macOS、Windows 的安装解析和启动策略，也不改变小程序运行时行为。

## Capabilities

### New Capabilities

- `wechat-devtools-installation-selection`：识别配置的微信开发者工具 CLI 与实际应用安装，供项目启动和宿主归属校验使用。

### Modified Capabilities

## Impact

- `patches/weapp-ide-cli@6.4.7.patch` 和 `pnpm-lock.yaml`，覆盖 `pnpm dev:open`、`pnpm open` 共用的安装选择逻辑。
- 补充安装识别回归验证及 Linux 验证说明；不新增运行时依赖。
