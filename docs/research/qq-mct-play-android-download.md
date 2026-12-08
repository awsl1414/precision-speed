# 腾讯 mct 渠道下载页的安卓下载链接获取链路

调查对象：`https://pvp.qq.com/zlkdatasys/mct/d/play.shtml?device=android` 的安卓下载按钮，点击后实际落到哪个地址、地址如何生成、能用多久。

调查时间：2026-12-04。测量出口为深圳 ChinaNet（AS4134），IPv4 `113.80.12.204`，IPv6 `240e:3bc:302a:8fb1::88c`。除特别说明外，全部为 curl 直接请求，未经浏览器。

## 结论

按钮的 `href` 是 `javascript:` 调用，没有静态下载地址。脚本从配置取一个 **不带 query 的裸链接**，交给 `window.location.href`。裸链接对 `GET` 固定返回 `302`，`Location` 指向一个**每次签发都变的临时签名地址**，那里才是可下载的 `200` / `206`。

```
裸链接  https://dlied4.myapp.com/myapp/1104466820/cos.release-40109/<包名>.apk
   │
   ├─ GET ──────→ 302  Location: https://{32hex}.dlied1.cdntips.net/<同一路径>?mkey=…&sign=…
   ├─ HEAD ─────→ 200  Content-Length / Accept-Ranges，无 Location
   │
   └─ 跟随 Location ──→ 200（全量）/ 206（Range）
```

手点得到的那条长地址（`https://115413b0f0ae7ee3269e155a92253333.dlied1.cdntips.net/...?...&sign=1796369310.…`）是这次 302 的产物，不是可复用入口。调查结束前回测该地址：子域仍能解析，但已返回 `408`。

## 页面结构

`play.shtml` 与 `play.shtml?device=android` 返回**完全相同**的 8538 字节模板（逐字节比对一致），`device` 只由客户端脚本读取。响应头无 `charset`，正文是 GB2312。页面 `cache-control: max-age=60`。

页面加载四个脚本：

| 脚本                                                               | 作用                                    |
| ------------------------------------------------------------------ | --------------------------------------- |
| `//ossweb-img.qq.com/images/js/PTT/ping_tcss_tgideas_https_min.js` | 埋点                                    |
| `//open.mobile.qq.com/sdk/qqapi.wk.js`                             | 手Q 环境判断（`mqq.device.isMobileQQ`） |
| `//img.itop.qq.com/js/1104466820.js?time=1672760959`               | 定义全局 `EAGLECFG`，即下载地址真源     |
| `//game.gtimg.cn/images/js/su/mct/play.v2.js`                      | 平台判断、拉起、下载分发                |

### 两个下载地址来源

页面内联的 `MCTCFG.androidURL` 是 **2023-01** 的旧保底值（`a2480356_8.2.1.9`），只有在拿不到更新的 `EAGLECFG` 时才用：

```js
function getEagleCfg(key) {
  return (typeof EAGLECFG !== 'undefined'
    && typeof EAGLECFG[key] !== 'undefined'
    && typeof EAGLECFG['timestamp'] === 'number'
    && EAGLECFG['timestamp'] >= 1672760959)
    ? EAGLECFG[key]
    : ''
}
```

`EAGLECFG` 实测内容（`timestamp` 对应 2026-09-23T01:00:08Z，`version` 12.1.1.1）：

| 键                  | 路径段                                                         |
| ------------------- | -------------------------------------------------------------- |
| `iosURL`            | `https://itunes.apple.com/cn/app/id989673964`                  |
| `androidURL`        | `10040714_com.tencent.tmgp.sgame_a4489946_12.1.1.1_lltJoL.apk` |
| `androidWechatURL`  | `10035674_com.tencent.tmgp.sgame_a4489947_12.1.1.1_RstLRL.apk` |
| `androidMqqURL`     | `10045079_com.tencent.tmgp.sgame_a4489949_12.1.1.1_sdIo0Q.apk` |
| `androidDefaultURL` | `2017_com.tencent.tmgp.sgame_a4489948_12.1.1.1_OaYO2W.apk`     |

四个都是 `https://dlied4.myapp.com/myapp/1104466820/cos.release-40109/` 下的文件。该脚本 `cache-control: max-age=600`，换包只改这一个文件，不必改页面。

### 按钮到 URL 的分发

PC 视图里两个按钮的 `href` 直接调用（GB2312 中文显示为乱码，此处转写）：

```html
<a id="iosDownload" href="javascript:uniformDownload({system:'iOS',platform:'pc_browser',…})">
  <a id="androidDownload" href="javascript:uniformDownload({system:'Android',platform:'pc_browser',…})"> </a
></a>
```

移动端渲染 `#w_dialog` 的两个按钮，`#download`（「未安装，立即下载」）调用无参的 `uniformDownload()`。

`uniformDownload()` 的选址逻辑：有 `options.url` 就用它，否则按 `platform` 取 —— 微信取 `androidWechatURL`、手Q 取 `androidMqqURL`、其余取 `androidURL`；若同时在微信且配置了 `wechatGameCenterURL`，后者优先。最后执行 `window.location.href = options.url`。

`?device=android` 走另一分支：`deviceJudgment()` 直接取 `androidURL`，不发拉起尝试，即「强制下载」。`play.v2.js` 中 `deviceType` 取值 `ios` / `iphone` / `ipod` / `ipad` / `android` / `androidWechat` / `wechatGameCenter` / `auto`，写错则无动作。

平台判断依据 `navigator.userAgent`：含 `micromessenger` 且不含 `wxwork` 判为微信，含 `weibo` 判微博，含 `qqmusic` 判 QQ音乐，再由 `mqq.device.isMobileQQ()` 覆盖为手Q。

## 302 与签名地址

裸链接 `GET`（任意 UA、任意 `Referer`、`Accept` 无关）返回：

```
HTTP/1.1 302 Found
Location: https://{32位hex}.dlied1.cdntips.net/dlied4.myapp.com/myapp/1104466820/cos.release-40109/10040714_….apk
          ?mkey=lego_ztc&f=00&sche_type=7&cip=113.80.12.204&proto=https&access_type=
          &sign={ts}.{32hex}.{32hex}.{43字符}&tx_domain=dlied4.myapp.com
          &tx_path=%2Fmyapp%2F1104466820%2F&tx_id=6c9382a8c8
Server: download_lego_ztc
Content-Length: 0
Content-disposition: attachment; filename=10040714_….apk
```

对比**同一个 IP 的裸链接 `HEAD`**：`200 OK`，带 `Content-Length: 1748020380` 与 `Accept-Ranges: bytes`，无 `Location`。`HEAD` 加 `Range` 则返回 `206`。GET/HEAD 的差异在连续 3 次重复中稳定。另外 `GET` 加上非空 `mkey`（如 `?mkey=abc`）会直接得到 `200` / `206` 而非 `302`，见下一节。

签名地址侧响应头：

```
Server: Lego Server
X-Cache-Lookup: Cache Hit / Cache Miss
X-CDN-ISP: CT
X-CDN-IP:  <各省节点 IP>
```

### `sign` 的形态与有效期

四段以 `.` 分隔：

| 段  | 长度 | 示例                                          | 观察                                                                                                                  |
| --- | ---- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 1   | 10   | `1796371449`                                  | Unix 秒。等于**签发时刻 + 约 660 秒**（多次采样 660 / 660 / 661 / 660）。这是有效期判据                               |
| 2   | 32   | `d549ce55f5698e11216170baca8ea2d8`            | hex。按批次成组变化：40 次 1 秒采样只出现 3 个值（31 / 5 / 4 次），同一批内多次签发完全相同。旧批次的值不会因换批失效 |
| 3   | 32   | `8344240352fa55afe2b2188ace5b476d`            | hex。跨小时级恒定（本应用内）                                                                                         |
| 4   | 43   | `aI-Swc4qZrlpPz_enuaaKeyb4EEb3vEy2c8czgS-pzg` | urlsafe base64 形态，每次签发都不同                                                                                   |

有效期实测：07:37:01 签发（段 1 = 07:48:01），t+0 至 t+540 都是 `206`；07:48:08 起变为 `408 Request Time-out`，响应体为空。把段 1 改成过去值 → `406`；改成未来值 → `406`；改段 2 或段 3 → `406`；改段 4 → `406`。即任一段被篡改都是 `406`，只有"真过期"是 `408`。

段 2 会随时间成批变化，但不影响已签发的地址：07:54:41 保存的完整 `sign`（段 2 = `78b224…`）在 07:56:16 段 2 已变为 `f8bea8…` 时仍返回 `206`，全量 5 秒拿到 174 MB。所以段 1 的时间戳是唯一的时间判据，段 2 只是签发批次的标识。

`cip` 与出口 IPv4 一致（`113.80.12.204`），但**不参与校验**：改成 `1.1.1.1` 仍是 `206`，全量下载仍是 40 MB/s 级别。该值随请求来源生成，换出口会变。

### 签名子域的 DNS

- `dlied4.myapp.com` → `183.61.169.137`，CNAME `dlied4.myapp.com.legodlied1.sched.dcloudstc.com`
- `dlied1.cdntips.net` **无 A 记录**，直接访问根域不可解析
- 真实签发出来的 32 位 hex 子域都能解析（实测落到 `183.61.254.191`、`182.100.45.84`、`124.95.149.53`、`124.95.149.22`、`113.142.186.x`）
- 自己编的 32 位 hex 子域（`ffff…`、`aaaa…`、`0123456789abcdef…`）**不解析**

即子域集合随签发动态扩展，无法事先枚举。

## 校验行为实测

对一个刚签发的完整 query 改动，取 `Range: bytes=0-0`：

| 请求                                                                                                       | 状态码   |
| ---------------------------------------------------------------------------------------------------------- | -------- |
| 完整原始 query                                                                                             | `206`    |
| 按原始顺序逐个删除 `f` / `sche_type` / `cip` / `proto` / `access_type` / `tx_domain` / `tx_path` / `tx_id` | 均 `206` |
| 按原始顺序删除 `mkey`                                                                                      | `401`    |
| 仅 `sign`（无 `mkey`）                                                                                     | `401`    |
| `sign` 改成 `1.2.3.4`                                                                                      | `406`    |
| `sign` 改成未来时间戳                                                                                      | `406`    |
| `sign` 依次替换四段中任一段                                                                                | `406`    |
| `sign=`（空值）                                                                                            | `302`    |
| `sign=&mkey=abc`                                                                                           | `206`    |
| 无任何 query                                                                                               | `302`    |
| `mkey=`（空值）                                                                                            | `302`    |
| `mkey=abc`                                                                                                 | `206`    |
| `MKEY=abc`（大写）                                                                                         | `302`    |
| `mkey=abc&mkey=def`                                                                                        | `200`    |

**参数顺序会改变结果**，各例重复 3 次结果一致：

| 请求                                          | 状态码 |
| --------------------------------------------- | ------ |
| `mkey=abc&sign={有效}`                        | `206`  |
| `sign={有效}&mkey=abc`                        | `401`  |
| `f=00&mkey=abc&sign={有效}`                   | `401`  |
| `mkey=abc&f=00&sign={有效}`                   | `206`  |
| `mkey=abc&sign={有效}&cip=1.1.1.1`            | `206`  |
| `mkey=abc&sign={有效}&tx_domain=evil.example` | `206`  |

综合来看，表现是：`mkey` 必须作为**第一个** query 参数且非空；`sign` 缺省或为空时只按 `mkey` 判放行；`sign` 非空时四段都参与校验，任一被改即 `406`。`cip`、`tx_domain`、`tx_path`、`tx_id` 均不参与校验，改动不报错。这些都是当前 CDN 节点的实现表现，未见公开文档。

## 文件本身

| 项目             | 值                                        |
| ---------------- | ----------------------------------------- |
| `Content-Length` | `1748020380`（1.628 GiB）                 |
| `Content-Type`   | `application/vnd.android.package-archive` |
| `Accept-Ranges`  | `bytes`                                   |
| `ETag`           | `"9519d9b6a5a95cab7156d3f6b925d49c-167"`  |
| `Last-Modified`  | `Sun, 20 Sep 2026 07:41:22 GMT`           |

ETag 后缀 `-167` 与 10 MiB 分片吻合（167 × 10485760 = 1,751,121,920，略大于文件长度）。这是从 ETag 形态推断的分片上传对象特征，未直接观测到分片过程。

四个变体的差异：

| 变体               | 字节数     | Last-Modified        |
| ------------------ | ---------- | -------------------- |
| `10040714`（安卓） | 1748020380 | 2026-09-20 07:41:22Z |
| `10035674`（微信） | 1748020380 | 2026-09-20 07:42:33Z |
| `10045079`（手Q）  | 1748020380 | 2026-09-20 07:42:37Z |
| `2017`（default）  | 1748020376 | 2026-09-20 07:42:34Z |

ETag 各不相同，说明是四个独立对象而非同一文件的不同入口。

### Range 边界

| 请求                                  | 结果                                                                   |
| ------------------------------------- | ---------------------------------------------------------------------- |
| `bytes=1048576-2097151`               | `206`，`Content-Range: bytes 1048576-2097151/1748020380`               |
| 跨 EOF：`1748019380-1748119379`       | `206`，`Content-Range: bytes 1748019380-1748020379/1748020380`（截断） |
| 起点越过 EOF：`1748020380-1748119379` | `416`                                                                  |
| 畸形：`100-50`                        | `416`                                                                  |

## 传输特征

同一出口、同一时段（本机连通性会波动，以下为单次观测值，不作基准）：

| 场景                        | 平均速率                                      |
| --------------------------- | --------------------------------------------- |
| 签名地址单连接 10 s         | 43.2 MB/s                                     |
| 签名地址单连接 20 s         | 41.9 MB/s                                     |
| 顺序 10 段 × 16 MiB         | 38.5 – 48.2 MB/s，无明显衰减                  |
| 4 并发连接各 6 s            | 12.4 / 11.0 / 11.7 / 6.6 MB/s，合计约 42 MB/s |
| 裸链接 + `mkey`，8 s × 2 次 | 35.3 / 43.5 MB/s                              |

并发不提升聚合速率。签名地址与裸链接的速率量级相同。

协议协商：裸链接和签名地址在 `curl --http2` 下都得到 `HTTP/1.1`。

## 未验证

- 浏览器/微信真实点击路径下的完整时序（本次全部为 curl，未在浏览器或微信内复现按钮点击）。
- `TGMediaList` 渠道覆盖：`play.v2.js` 有 `?media=` 查表替换四个地址的逻辑，但 `TGMediaList` 在本页所有脚本中均无定义，实际走的是 `{}` 分支；渠道表若由外部注入，未能确认其内容。
- `wechatGameCenterURL` 在 `EAGLECFG` 中不存在，微信内是否会走到游戏中心跳转未验证。
- `mkey` 与 `sign` 绑定关系的服务端成因（`mkey` 前置时 `sign` 缺失也放行，`sign` 前置时报 `401`）。
- 不同出口 IP / 省份下的 `cip` 取值与节点选择差异。
- `sign` 段 3 恒定性是否对所有 `myapp` 应用成立（本次只验证 `1104466820`）。
- 延迟、丢包等其他网络指标（本次只测吞吐）。
