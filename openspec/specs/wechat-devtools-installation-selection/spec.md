# wechat-devtools-installation-selection Specification

## Purpose

让项目开发命令能从配置的微信开发者工具启动入口识别实际安装，并把版本信息、Electron 用户目录和监听服务归属绑定到同一安装，避免因 Linux 软件包的文件布局差异而失败或误连其他实例。

## Requirements

### Requirement: 识别 Linux 社区版安装

开发工具链 SHALL 识别 Arch 社区版的系统启动脚本和安装目录内的 CLI，使用实际应用元数据确定版本与渠道，并使用所选 CLI 启动。

#### Scenario: 使用系统启动脚本打开项目

- **GIVEN** `/usr/bin/wechat-devtools-cli` 是 Arch 软件包的启动脚本，`/opt/wechat-devtools-linux` 中存在对应应用
- **WHEN** 开发者使用该路径执行 `pnpm dev:open` 或 `pnpm open`
- **THEN** 安装检查通过并进入现有 CLI 启动流程，不要求重新配置路径
- **AND** 启动仍使用 `/usr/bin/wechat-devtools-cli`，安装详情报告实际应用的版本与渠道

#### Scenario: 使用安装目录内的 CLI

- **WHEN** 开发者直接选择 `/opt/wechat-devtools-linux/bin/wechat-devtools-cli`，或选择指向该文件的软链接
- **THEN** 识别到与系统启动脚本相同的应用安装，不把两者列作不同安装

#### Scenario: 未找到匹配应用

- **WHEN** 上述入口对应的应用资源缺失，或应用元数据不属于微信开发者工具
- **THEN** 安装检查失败，不启动 CLI，也不换用另一套安装

### Requirement: 验证已选社区版宿主归属

开发工具链 SHALL 使用所选 Arch 社区版安装的实际 Electron 用户目录，并继续校验其宿主和监听端口的进程归属。

#### Scenario: 用户目录遵循 XDG 约定

- **WHEN** 安装检查识别到受支持的 Arch 社区版布局
- **THEN** 用户目录为 `${XDG_CONFIG_HOME:-$HOME/.config}` 下以应用包名命名的目录

#### Scenario: 监听端口属于另一套安装

- **WHEN** 显式选择的端口由不属于所选安装的进程监听
- **THEN** 拒绝该端口，不连接或终止该进程
