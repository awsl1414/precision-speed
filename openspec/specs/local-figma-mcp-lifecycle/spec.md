# local-figma-mcp-lifecycle Specification

## Purpose

让同一台开发机上的项目终端统一查看、启动和停止共享 Figma MCP，不必寻找最初启动服务的终端。命令区分服务本身、Desktop Bridge 和未知端口占用，避免误判或影响其他程序。

## Requirements

### Requirement: 从任意项目终端停止共享服务

`pnpm figma:stop` SHALL 从同机任意项目终端正常停止由新版 `figma:start` 或 `figma:serve` 启动的共享实例。只有确认管理、HTTP 和桥接端口全部释放后，才报告停止成功。

#### Scenario: 前台或后台服务由另一个终端启动

- **WHEN** 一个终端启动项目服务，另一个终端运行 `pnpm figma:stop`
- **THEN** 正常停止同一个项目实例，无需找到原终端。前台命令随服务退出，后台实例不再监听。
- **AND** 随后可从任意项目终端重新启动共享服务。

#### Scenario: 重复停止或从未启动

- **WHEN** 未运行项目实例且所需端口均未被监听，用户运行 `pnpm figma:stop`
- **THEN** 命令成功结束并明确报告服务已停止，不要求用户寻找原终端。

#### Scenario: 未能确认停止

- **WHEN** 项目服务已收到停止请求，但在等待时限内仍不能确认相关监听已释放
- **THEN** 命令以非零状态结束，指出仍未确认的端口或阶段，并提供日志位置或下一条诊断命令，不报告停止成功。

### Requirement: 复用实例并区分服务与桌面桥状态

`pnpm figma:start` SHALL 复用已运行的项目实例；同机并发启动不得产生第二个成功监听的项目实例。`pnpm figma:status` SHALL 区分未运行、运行中以及正在启动或停止的实例；运行中时显示前台或后台模式，并单独报告 Desktop Bridge 是否连接。

#### Scenario: 桌面桥未连接

- **WHEN** 项目 MCP 已经就绪，但 Figma Desktop 未运行插件或 Desktop Bridge 探针失败
- **THEN** `figma:start` 和 `figma:status` 报告 MCP 已运行及桌面桥尚不可用，不启动第二份实例或提示服务整体已退出。
- **AND** 可用 `figma:stop` 停止服务，不依赖 Figma Desktop 响应。

#### Scenario: 从另一个终端查看正在运行的服务

- **WHEN** 在前台或后台实例运行期间，从另一个项目终端执行 `figma:status`
- **THEN** 输出实例运行模式、管理状态，以及连接到的文件名和文件键（仅探针成功时）。

#### Scenario: 多个终端同时启动

- **WHEN** 同机多个终端同时运行 `figma:start`，或在 `figma:serve` 启动期间运行 `figma:start`
- **THEN** 最多只有一个项目实例成功监听。其他命令复用该实例，或明确报告启动仍在进行，不误报为未知进程占用。

### Requirement: 保留无法确认归属的监听服务

对无法可靠确认是本项目实例的占用，Figma 命令 SHALL 保留现有监听进程，不发送终止信号，不自动换端口，不向归属不明的监听器发送管理凭据。

#### Scenario: 旧版未受管理实例或其他进程占用端口

- **WHEN** 所需端口已被监听，但无法验证其项目实例身份
- **THEN** `figma:start`、`figma:status` 和 `figma:stop` 报告具体占用端口、可获得的非敏感排查信息或本机查询命令，并以非零状态结束。
- **AND** 已存在的监听继续运行，用户从正确的客户端或终端释放后才可启动新版服务。
