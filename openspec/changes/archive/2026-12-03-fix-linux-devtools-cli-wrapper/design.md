# Design

## Context

`weapp-ide-cli@6.4.7` 的安装检查区分启动入口 `cliPath`、用于读取元数据和计算安装 ID 的 `appPath`，以及用于检查 Electron `SingletonLock` 的 `profileDir`。本机 `/usr/bin/wechat-devtools-cli` 经 `realpath` 仍在 `/usr/bin`；`pnpm wv ide devtools list --json` 已复现该入口无法识别安装。实际 `resources/app.asar` 将根 `package.json` 标记为 unpacked，现有 ASAR 读取器已经能从 `app.asar.unpacked/package.json` 读到 `wechat-devtools`、`2.02.2609250` 和 Stable 渠道标记。

## Goals / Non-Goals

**Goals:** 将 Linux 社区版启动入口归到真实应用安装，并保持现有启动顺序、显式路径选择和宿主校验。

**Non-Goals:** 不执行脚本来探测安装目录，不搜索任意 `/opt` 子目录，不兼容未验证的 Linux 发行包布局，不改变安装发现优先级或 automator 策略。

## Decisions

1. **仅为已知 Linux 布局增加候选。** 保留现有的相邻应用探测。对于规范化后恰为 `/usr/bin/wechat-devtools-cli` 的入口，使用已核实的 Arch 打包路径 `/opt/wechat-devtools-linux`；对于规范化后位于该安装布局 `bin/` 下的同名 CLI，使用其父安装目录。校验启动依赖存在且可执行（`2.02.2609250_2-2` 起 `bin/wechat-devtools` 指向 `/usr/bin`），应用资源、Electron 可执行文件和 unpacked `package.json` 必须落在所选安装内；这也是启动脚本实际读取的元数据文件。相比解析任意 Shell 脚本、扫描磁盘或把所有同名 CLI 都绑定到 `/opt`，这个分支范围明确，且不会因模糊匹配而接管其他安装。
2. **不替换执行入口，也不另建安装 ID。** 启动继续使用所选 CLI，不能用 `/opt` 下的脚本替换 `/usr/bin` 的封装逻辑；两个入口使用同一个真实 `app.asar` 路径，沿用现有安装 ID 与安装根推导，保证真实 Electron 位于受校验的安装内。元数据缺失或不匹配时仍报错，不合成版本和渠道，也不跳过校验。
3. **按已识别布局确定配置目录。** 仅对该布局按启动脚本使用非空 `XDG_CONFIG_HOME`，否则使用 `$HOME/.config`；读取应用包名，并按启动脚本同样的规则校验其为安全目录名。以包名目录作为 `profileDir`，不使用 `<中文应用名>/<appPath 哈希>` 或内部的 `app/Default`，因为实机 `SingletonLock` 位于包名目录；不检查共享 XDG 配置根的锁。已选社区版从 `app/WeappLocalData` 读取服务端口设置，不在该目录写入项目信任配置。其余平台和布局沿用原逻辑。
4. **扩充现有 pnpm 补丁。** 将变更合并到 `patches/weapp-ide-cli@6.4.7.patch`，保留原有的等待端口修复，同步锁文件。相比在 `weapp-vite.config.ts` 中注入改写路径，补丁覆盖共享安装检查，且不影响项目构建配置。

## Risks / Trade-offs

- [软件包移动或换版] → 未验证的路径仍报错；更新布局时用实际安装和回归夹具核对，不添加宽泛兜底。
- [安装已识别但 IDE 未登录或端口未开放] → 静态安装验证与真实 IDE 验收分别记录；仅在确认登录与服务端口后运行打开命令。

## Migration Plan

通过 pnpm 更新补丁并同步锁文件，验证冻结安装可复现。已有 `cliPath` 无需变更；如需回滚，同时恢复补丁和锁文件后重新安装。
