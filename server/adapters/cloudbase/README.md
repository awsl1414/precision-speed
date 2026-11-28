# `precision_business` 云函数

当前入口处理 `identity.open`、`identity.session` 和 `identity.close`。业务行为和部署边界见 [微信云开发业务交付 ADR](../../../openspec/changes/add-mini-program-experience/cloud-delivery.md)。

## 本地构建

在已安装根项目依赖的 macOS 或 Linux 工作区执行。构建使用项目的 Node 26、Vite、npm 11 和系统 `zip`。函数的运行目标为 Node.js 24.11。

```sh
node --test tests/cloud-identity/*.test.ts
node server/adapters/cloudbase/business/build.mjs
unzip -tq server/adapters/cloudbase/dist/precision_business.zip
```

构建生成 `dist/precision_business/` 和 `dist/precision_business.zip`。ZIP 根目录包含 CommonJS `index.js`（导出 `main`）、独立清单和锁文件，以及 `npm ci` 安装的生产依赖。应用代码由 Vite 从现有 TypeScript 模块打包，SDK 由函数自己的锁文件固定为 `wx-server-sdk` 4.0.2。构建只从 npm 公共 registry 安装锁定版本，跳过依赖安装脚本。

## 函数设置

环境管理员先确认发布主体为 `wx4019422773c0513e`、环境为 `cloud1-d4glydpw2e4d6678f`，核对小程序绑定、环境区域与数据库额度，并在控制台确认后端为 V1（`scf`）且可选 `Nodejs24.11`。[CloudBase 后端类型](https://docs.cloudbase.net/cloud-function/v2) · [CloudBase 函数配置](https://docs.cloudbase.net/cli-v1/functions/configs)

| 字段                 | 值                                                             |
| -------------------- | -------------------------------------------------------------- |
| `envId`              | `cloud1-d4glydpw2e4d6678f`                                     |
| `functionRoot`       | `./dist`，相对 [cloudbaserc.json](./cloudbaserc.json)          |
| 名称、类型、入口     | `precision_business`、`Event`、`index.main`                    |
| 运行时、内存、超时   | `Nodejs24.11`、256 MB、30 秒                                   |
| 依赖安装、触发器     | `installDependency: false`。微信云调用触发，定时触发器列表为空 |
| `PRECISION_WX_APPID` | `wx4019422773c0513e`                                           |
| `CLOUDBASE_ENV`      | `cloud1-d4glydpw2e4d6678f`                                     |
| `ALLOW_WX_DEVTOOLS`  | 发布环境使用 `false`。独立验收环境可显式设为 `true`            |

授权部署者可在本目录使用 CloudBase CLI，以 COS 上传模式从 `dist/precision_business/` 发布本地依赖，或通过支持关闭依赖安装的授权上传入口提交 ZIP。记录所用 Git 提交和环境中的函数版本。保持 SDK 调用作为该函数的入口，公网网关路径留空。[CloudBase CLI 部署配置](https://docs.cloudbase.net/cli-v1/functions/deploy)

ADR 的公开 AppID 配置 `WX_APPID` 在函数中以 `PRECISION_WX_APPID` 注入。`wx-server-sdk` 可能从宿主的 `WX_APPID` 读取当前调用 AppID，预期 AppID 需要独立的配置来源。[微信服务端 SDK](https://www.npmjs.com/package/wx-server-sdk/v/4.0.2)

密钥持有人在函数的服务端环境变量中注入 `IDENTITY_HASH_KEY`，值为 32 个随机字节的无填充 base64url 编码。环境变量变更后确认函数版本使用预期的密钥配置。使用稳定密钥，并在变更前规划用户键迁移，因为密钥变更会改变既有用户键和会话绑定。应用、构建和部署配置文件中只使用表中的公开参数。V1 运行身份使用平台自动下发的临时凭证，管理员需确认该身份对本环境集合的访问权限。[函数环境变量](https://docs.cloudbase.net/cloud-function/function-configuration/env) · [CloudBase 后端类型](https://docs.cloudbase.net/cloud-function/v2)

## 集合和权限

在文档型数据库中创建以下四个集合。各集合使用 `_id` 的内置唯一主键。

| 集合              | `_id`                                       | 其余字段、索引和维护方式                                                                                                                                                    |
| ----------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`           | AppID 和 OpenID 的带密钥摘要，64 位十六进制 | `nickname` 为字符串                                                                                                                                                         |
| `nickname_claims` | 昵称的 6 位大写十六进制短码                 | `userId` 为 `users._id`                                                                                                                                                     |
| `sessions`        | 会话凭证的 64 位十六进制哈希                | `userId`、`appId`、`environmentId` 为字符串，`expiresAtMs` 为 Unix 整毫秒，`revokedAtMs` 为 `null` 或 Unix 整毫秒。创建 `(expiresAtMs ASC, _id ASC)` 普通组合索引供清理使用 |
| `maintainers`     | `users._id`                                 | `enabled` 为布尔值。管理员以验收账号生成的唯一昵称查询 `users._id`，再在此集合写入或撤销角色                                                                                |

分别给四个集合应用以下客户端安全规则。函数对 `users`、`nickname_claims` 和 `sessions` 执行业务读写，对 `maintainers` 只执行业务读取。控制台角色管理限定为经授权的环境管理员。[文档型数据库安全规则](https://docs.cloudbase.net/database/security-rules) · [索引管理](https://docs.cloudbase.net/database/data-index)

```json
{ "read": false, "write": false }
```

函数客户端访问规则在环境的云函数权限控制中应用。入口随后核验 SDK 提供的 AppID、环境和微信调用来源。[CloudBase 函数访问控制](https://docs.cloudbase.net/cloud-function/security-rules)

```json
{
  "*": { "invoke": false },
  "precision_business": { "invoke": true },
  "precision_maintenance": { "invoke": false },
  "precision_media_http": { "invoke": false }
}
```

## 目标环境验收

待授权人员在环境中验证微信端直达上下文、非直达来源拒绝、登录后账号绑定及换号、同号并发登录、冲突后事务回滚、撤销与维护去权。用客户端 SDK 验证四个集合的读写拒绝，并核对函数规则和会话索引。会话读取按 7 天截止即时拒绝，物理清理由 ADR 中单独的维护入口接续。

当前锁文件的 npm 审计报告 5 项高危和 1 项中危，计入受影响的依赖链，涉及 SDK 引入的 `axios`、`lodash.set` 和 `lodash.unset`。审计给出的整体修复方案会将微信 SDK 降级到 `2.5.3`。发布前需要评估上游修复及这些公告对当前入口的适用性。[npm 审计说明](https://docs.npmjs.com/cli/v11/commands/npm-audit/)
