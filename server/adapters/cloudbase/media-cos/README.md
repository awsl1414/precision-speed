# 社区私有 COS 接入

本模块供 CloudBase V1（SCF）函数装配。对象登记、读图授权、清理领取和证据保留仍由社区图片服务及其事务存储负责。 [云交付约定](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图) · [对象存储端口](../../../modules/community-media/ports.ts)

## 桶与权限

使用同地域独立的标准私有 COS 桶，注入 `COS_BUCKET`（完整 `BucketName-APPID`）和 `COS_REGION`（如 `ap-shanghai`）。桶必须从未启用版本控制，保持私有 ACL，关闭公共访问及 CDN。COS 依赖该版本控制状态执行原子的 `x-cos-forbid-overwrite: true`。将 `community-media/staging/` 配置为 2 天生命周期。封存和净化前缀按业务状态清理。微信小程序的上传合法域名填 `https://<bucket>.cos.<region>.myqcloud.com`，下载合法域名填媒体 HTTP 网关。 [条件复制](https://cloud.tencent.com/document/product/436/10881) · [COS 生命周期](https://cloud.tencent.com/document/product/436/17029)

| 函数                    | 适配器                        | COS 权限范围                                                                                                                                                                                                              |
| ----------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `precision_business`    | `createCosUploadStorage`      | staging 的 `PostObject`、`HeadObject` 和复制源 `GetObject`。sealed 的 `HeadObject` 和复制目标 `PutObject`，要求 `cos:x-cos-forbid-overwrite` 为 `true`。                                                                  |
| `precision_maintenance` | `createCosMaintenanceStorage` | 三个媒体前缀内的单对象 `DeleteObject`。桶级 `GetBucket` 的 `cos:prefix` 限定为 `community-media%2Fstaging%2F`、`community-media%2Fsealed%2F`、`community-media%2Fderived%2F`。                                            |
| `precision_maintenance` | `createCosDerivationStorage`  | sealed 的 `GetObject`，`community-media/derived/*/full` 和 `community-media/derived/*/thumb` 的 `HeadObject` 与 `PutObject`。派生 `PutObject` 要求 `cos:x-cos-forbid-overwrite` 为 `true`、`cos:x-cos-acl` 为 `private`。 |
| `precision_maintenance` | `createCosReviewReader`       | 审核专用临时角色凭证仅具净化大图（`community-media/derived/*/full`）的 `GetObject`。                                                                                                                                      |
| `precision_media_http`  | `createCosImageReader`        | 独立 CAM 凭据仅具 `community-media/derived/*` 的 `GetObject`。                                                                                                                                                            |

应用策略时使用具体桶的资源 ARN，保留 HTTPS 约束。运行角色的权限限于表中的对象和桶操作。为 staging 的 `PostObject` 明确拒绝公共 ACL 和带非空 `x-cos-grant-*` 的写入，防止附加表单字段改变权限。 [COS CAM 支持的动作](https://cloud.tencent.com/document/product/598/69901) · [COS 条件键](https://cloud.tencent.com/document/product/436/71307)

## 函数装配

- 工厂接收 `{ bucket, region, credentials }`。`credentials()` 提供 `{ secretId, secretKey, sessionToken?, expiresAtMs? }`，有效期使用 Unix 毫秒。事件函数在每次调用内读取 SCF 的运行角色临时凭据，优先使用按调用更新的 context。环境变量 `TENCENTCLOUD_SECRETID`、`TENCENTCLOUD_SECRETKEY`、`TENCENTCLOUD_SESSIONTOKEN` 会在热实例复用时老化。HTTP 函数使用独立注入的 `MEDIA_HTTP_SECRET_ID` 和 `MEDIA_HTTP_SECRET_KEY`。 [SCF 运行角色](https://cloud.tencent.com/document/product/583/47933) · [SCF 凭据更新](https://cloud.tencent.com/document/faq/583/9180)
- 上传端口按业务给定的到期时刻签表单，上限 5 分钟。表单按原样提交，包含从私有桶继承 ACL 的 `acl=default`，以及临时凭据对应的签名字段。文件字段 `file` 放在签名字段之后。HEAD 返回精确字节数和原样 ETag，缺失时返回 `null`。 [COS POST Object](https://cloud.tencent.com/document/api/436/14690) · [COS HEAD Object](https://cloud.tencent.com/document/product/436/7745)
- 封存同时签入源 ETag 条件和目标禁止覆盖头。连接异常或暂态 HTTP 响应可在原租约内重放一次。复制替换 staging 元数据，在目标写入来源键与 ETag 的摘要。遇到目标已存在、来源变更或结果未知时，仅在目标 HEAD 证实该摘要匹配后恢复成功。业务层继续按租约与登记复核并认领。删除只处理已领取租约的具体键，COS 已确认缺失视为成功。请求签名和本机 HTTP 超时受业务租约约束。COS 已接收的写入可能晚于客户端超时完成，需保留业务登记和清理宽限。 [COS 复制回执及条件](https://cloud.tencent.com/document/product/436/10881) · [COS DELETE Object](https://cloud.tencent.com/document/product/436/7743)
- 巡检对每个前缀独立调用 `listObjects({ kind, limit, marker? })`，每页最多 50 条。按原值传递 `nextMarker` 至下页。将返回的 `keys` 交给 `observeUnregisteredObject`，包括空页在内依 `nextMarker` 判断是否结束。清理函数负责等待 24 小时并再次核验。 [COS List Objects](https://cloud.tencent.com/document/product/436/7734)
- HTTP 网关每次先调用 `authorizeImageRead`。将其成功结果交给 `readSanitizedImage`，获得不超过 5 MiB 且 MIME 和字节数吻合的对象字节。读取故障按交付约定映射为 503。响应使用业务授权给出的 MIME 与 `Cache-Control: private, no-store`。审核调用只把 `signReviewGet` 返回的地址交给微信媒体审核。业务响应、监控和日志排除读图凭据、签名 URL 和 COS 原始错误。

### 封存读与净化写

维护工作者只传入 `beginDerivation` 返回的服务端租约。令租约覆盖一次函数执行，从事务返回后读取、净化和写入，再把确认后的元信息交给 `commitDerivation`。示例中的 `media`、`cosOptions` 和 `target` 由维护入口装配，`target` 指向已领取的帖子版本及图片。

```ts
import { createCosDerivationStorage } from './media-cos/index.ts'
import { processCommunityImage } from './media-processing/index.ts'

const storage = createCosDerivationStorage(cosOptions)
const lease = await media.beginDerivation(target)
if (lease) {
  const input = await storage.readSealedImage(lease)
  const variants = await processCommunityImage(input)
  const metadata = await storage.writeSanitizedImages(lease, variants)
  const committed = await media.commitDerivation(target, lease.attemptId, metadata)
  if (committed) {
    // 维护入口可用 lease.keys.full 和 metadata.full.contentDigest 继续审核。
  }
}
```

- 封存 GET 签入 `If-Match` 和 `Range: bytes=0-<认领字节数减一>`。`200` 要求无 `Content-Range`，`206` 要求 `Content-Range` 覆盖整个已认领对象。两者都核对原样强 ETag、`Content-Length` 和流的实际长度，上限为 20,000,000 字节。拒绝源变化、重定向、意外编码及版本标记。 [COS GET Object](https://cloud.tencent.com/document/product/436/7753)
- 只写租约中已登记的 `/full` 和 `/thumb`。小图写入前先确认大图。PUT 签入 `Content-Length`、`Content-Type`、`Content-MD5`、`x-cos-meta-content-sha256`、私有 ACL 和防覆盖条件。COS 校验传输 MD5，HEAD 核对尺寸、类型、强 ETag 和按本地字节重算的 SHA-256。收到成功 PUT 回执时，HEAD 还带该 ETag 的 `If-Match`。 [COS PUT Object](https://cloud.tencent.com/document/product/436/7749) · [COS HEAD Object](https://cloud.tencent.com/document/product/436/7745) · [COS MD5 校验](https://intl.cloud.tencent.com/zh/document/product/436/32467)
- 同租约重放应传同一份净化结果。收到 `409 FileAlreadyExists` 或 PUT 结果未知时，只有 HEAD 确认同一个登记键的元信息匹配才认作成功。结果未知且 HEAD 确认缺失时，原租约内可再发一次条件 PUT。冲突、核对失败及租约到期返回 `UNAVAILABLE`。部分成功或晚到的对象仍归原尝试的登记键，清理由已有租约和宽限处理。两个对象均确认且租约仍有效后才返回元信息，最终认领以 `commitDerivation` 的事务结果为准。
- 派生角色对目标 PUT 附加 HTTPS、私有 ACL 和禁止覆盖条件，并拒绝非空 `x-cos-grant-*`。派生适配器只需要 sealed GET 及两个派生后缀的 HEAD 和 PUT。独立审核凭据的读权限继续限定在净化大图。 [COS 条件键示例](https://cloud.tencent.com/document/product/436/71307)

### 图片审核签发

SCF 每次调用更新的运行角色 context 凭据只有三个字段，环境变量也没有配套的到期时间。审核签发使用专用 CAM 角色的 STS `AssumeRole` 凭据。将当次 context 中的 SecretId、SecretKey 和 SessionToken 一起用于认证 STS 调用。请求 `DurationSeconds: 3600`，将 SDK 返回的结果对象（HTTP JSON 中的 `Response`）传给 `readCosReviewCredentials`，把其中的 `ExpiredTime` 从 Unix 秒转为毫秒。可在剩余有效期足够时复用专用凭据。`createCosReviewReader` 要求实际到期时间覆盖签发后的完整 40 分钟，缺失或不足即签发失败。 [SCF 凭据更新](https://cloud.tencent.com/document/faq/583/9180) · [STS AssumeRole](https://cloud.tencent.com/document/api/1312/48197)

管理员创建审核角色并将权限限定为指定桶内 `community-media/derived/*/full` 的 HTTPS `name/cos:GetObject`，会话上限须至少为 3600 秒。使用 `qcs:assume_principal_arn` 将审核角色的信任策略限定为定时函数的 SCF 运行角色，并给该调用角色授予扮演指定审核角色的权限。正式启用前验证该角色链能够签发并下载净化大图，且读取缩略图、封存对象、列桶、写入和扮演其他角色均被拒绝。 [角色信任策略](https://cloud.tencent.com/document/product/598/19381) · [扮演角色授权](https://cloud.tencent.com/document/product/598/19422) · [COS 授权](https://cloud.tencent.com/document/product/436/31923)

定时工作者将上述凭据提供方交给 `createCosReviewReader`，再把 reader 与目标小程序的 AppID、服务端 `WX_APP_SECRET` 装配到 `createWechatImageReviewer`。调用方从已领取的当前版本读取可信作者 OpenID，并在净化大图写入并确认后传入 `{ authorOpenId, fullKey }`。返回 `{ status: 'submitted', traceId }` 时由工作者私存关联。返回 `{ status: 'unavailable' }` 时进入审核暂不可用流程。微信侧需启用内容安全接口及异步消息推送，并在验收时使用近两小时访问过目标小程序的作者账号。 [稳定凭证](https://developers.weixin.qq.com/miniprogram/dev/server/API/mp-access-token/api_getstableaccesstoken.html) · [图片审核](https://developers.weixin.qq.com/miniprogram/dev/server/API/sec-center/sec-check/api_mediacheckasync.html)

## 打包与验收

适配器使用 Node.js ESM 和锁定的 `cos-nodejs-sdk-v5@3.0.0`。COS 请求签名与 XML 解析使用 SDK 公开接口，HTTP 使用 Node.js 原生 `fetch` 的请求时限和响应流，禁用重定向。纳入对应函数构建时，将 SDK 作为外部运行依赖，在各自部署包的清单和锁文件锁定该版本，随现有 Node 24 构建流程安装。 [COS 请求签名](https://cloud.tencent.com/document/api/436/7778) · [COS Node.js SDK](https://github.com/tencentyun/cos-nodejs-sdk-v5)

从仓库根目录运行以下命令，`node24` 为 Node.js 24.11.1 可执行路径。本地用例在注入的 HTTP 传输层校验 SDK 签名、表单、条件重放、封存完整读取、净化写入竞态、巡检分页与读图限制。

```sh
npm ci --prefix server/adapters/cloudbase/media-cos --ignore-scripts --registry=https://registry.npmjs.org
node24 --test tests/cloud-media-cos/*.test.ts tests/community-media-server/*.test.ts
```

正式环境验收需核对桶的版本控制及公开访问状态、角色负权限、微信 multipart 上传大小与过期边界、封存重放后的原始字节、真实巡检游标和凭据续期，并从微信媒体审核及 HTTP 网关分别读回净化对象。
