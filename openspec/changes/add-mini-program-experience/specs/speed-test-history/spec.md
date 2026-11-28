# Spec Delta

## Purpose

本机测速历史用于回看同一设备的成功成绩，支持查看排行公开状态和删除，用户无需为每次成功测速单独保存。

## ADDED Requirements

### Requirement: 保存并回看本机历史

小程序 SHALL 自动保存最近 100 条本机成功成绩，按完成时间从新到旧展示。超出容量时移除最早的本机记录。

#### Scenario: 查看记录列表和详情

- **WHEN** 用户打开历史并选择一条记录
- **THEN** 列表与详情展示完成时间、下载、上传、请求延迟及测速网络类型，详情还展示排行公开状态并提供当前状态适用的操作。

#### Scenario: 暂无成绩或本机写入失败

- **WHEN** 当前设备无记录，或当前成绩未成功写入历史
- **THEN** 空列表提供去测速入口。写入失败仍展示本次结果并提示未存入历史。

### Requirement: 删除成绩及同步撤回

小程序 SHALL 允许用户在本机记录详情中确认删除。仍在公开期内的已公开成绩必须同步撤回，撤回成功后才移除本机记录。

#### Scenario: 仅删除本机记录

- **WHEN** 记录未公开、已经撤回或达到公开截止时间
- **THEN** 用户确认后移除本机记录。

#### Scenario: 删除公开记录

- **WHEN** 用户确认删除仍公开的本机记录
- **THEN** 先按操作校验登录并撤回公开成绩。撤回失败时保留本机记录并可重试。

#### Scenario: 删除当前结果

- **WHEN** 被删除的记录正在测速结果页显示
- **THEN** 测速页回到待测。

<details>
<summary>查看流程图</summary>

```mermaid
flowchart TD
    Select(["在详情选择删除记录"])
    Public{"成绩仍处于公开状态？"}
    Local["确认删除本机记录"]
    Both["确认删除并撤回"]
    Withdraw{"登录后撤回成功？"}
    Retry["保留本机记录，可重试"]
    Delete["移除本机记录"]

    Select --> Public
    Public -->|否| Local --> Delete
    Public -->|是| Both --> Withdraw
    Withdraw -->|成功| Delete
    Withdraw -->|撤回失败| Retry
    Retry -->|重试| Both
```

</details>
