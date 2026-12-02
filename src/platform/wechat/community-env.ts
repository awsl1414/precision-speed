// 社区总开关的唯一出处。关闭社区：把这里改成 false，重新构建并发布。
// Hub 仓必须同值：PS_COMMUNITY_ENABLED=false，整组社区路由不注册。两处不做运行期同步，
// 不一致时小程序会显示一个后端 404 的社区。
//
// 为什么是源码常量而不是构建期 env：底栏「社区」写在 app.json 里，是静态配置。weapp-vite 为了生成
// app.json，会在 Node 里求值 app.vue 的 defineAppJson 宏；那次求值读不到 import.meta.env
// （undefined），rolldown-require 也不继承 Vite 的 define，所以 env 在这条路径上永远拿不到值，
// 详见 .tmp/t71-fe-community-switch-report.md 的实测。源码常量走的是普通 import 链，宏求值与
// 运行期读到的是同一个值，app.json 与自定义底栏始终一致。
//
// 默认开启：社区是既有功能，关闭必须是显式决定并随发布生效。
export const communityEnabled: boolean = true
