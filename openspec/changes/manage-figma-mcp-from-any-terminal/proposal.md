# Proposal

## Why

后台 `figma:start` 已经可以跨终端停止，但 `figma:serve` 前台运行时没有管理入口，忘记原终端后只能看到端口被占用。重复停止时，即使服务已停且端口空闲，当前提示仍要求去找原终端，容易让人误判。

## What Changes

- 从任意同机项目终端用 `figma:status` 查明共享服务是否运行、前台或后台模式，以及 Desktop Bridge 是否连接。
- 用 `figma:stop` 停止项目启动的前台或后台服务，确认已释放监听；服务已停止且端口空闲时，重复停止直接报告「已停止」。
- `figma:start` 复用已运行的项目实例，不因切换终端或 Desktop Bridge 未连接而另开服务；停止后可从任意项目终端重新启动。
- 旧实例或其他程序占用端口、无法确认归属时，报出占用位置和可用的本机排查信息，不终止不明进程。

## Capabilities

### New Capabilities

- `local-figma-mcp-lifecycle`：同一台开发机上的项目 Figma MCP 启停、状态与端口冲突反馈。

### Modified Capabilities

## Impact

涉及 `scripts/serve-figma-mcp.mjs`、项目命令的使用说明和本机生命周期测试。不改变 Figma 插件、客户端 MCP 配置、本机端点或设计文件；不引入自启动、自动强杀或远程管理。
