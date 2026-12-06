// 全仓唯一的网络请求超时来源。发往 Hub 的请求默认取 `HUB_REQUEST_TIMEOUT_MS`；
// 只有下面写明理由的调用点才覆盖它。测速的测量窗口不是网络超时，不在这里，
// 见 `measurement-adapter.ts` 与 `features/speed-test/candidate-round-contract.ts`。

/**
 * Hub 请求的默认超时。
 *
 * 客户端预算必须严格大于 Hub 的服务端天花板 `server.middlewares.timeout_request.timeout`
 * （Hub `config/{development,production}.yaml` 默认 30000ms），否则服务端本可返回的
 * `408`/`503` 还没回来就被本地超时截断，丢掉的正是要排查的服务端原因。留 1s 余量取
 * 31000ms，服务端响应先于本地截止到达。
 *
 * 这是跨仓常量：Hub 改服务端上限时必须同步改这里（对账依据是 Hub 的
 * `docs/wiki/timeouts.md` 与 `openspec/specs/speed-test-ranking/spec.md`）。
 */
export const HUB_REQUEST_TIMEOUT_MS = 31_000

/**
 * 精确上传（`wx.uploadFile` 传社区配图）的超时，是按调用类型覆盖默认值的唯一例外。
 *
 * 覆盖理由来自两端各自既有的上限：Hub 对精确上传单独放行 60 秒
 * （`middleware/private_file_limits.rs`，不受 30 秒请求天花板约束），小程序侧
 * `wx.uploadFile` 未传 `timeout` 时走宿主默认的 60 秒；而单图上限 20 MiB
 * （`COMMUNITY_MAX_IMAGE_BYTES`）在慢速移动网络下本来就可能传满这个量级。
 * 套用默认的 31 秒会把「今天能传完、服务端也接受」的图片在本地截断，用户只看到
 * 无业务信息的传输失败。因此取 60 秒 + 1 秒余量，与默认值同一套「严格大于服务端」的取法。
 */
export const HUB_UPLOAD_TIMEOUT_MS = 61_000
