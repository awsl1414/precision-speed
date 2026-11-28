# 社区配图净化与派生

## 维护入口接入

`processCommunityImage(bytes, declaredMime?)` 接收一张已封存图片的 `Buffer`。调用方按 `beginDerivation` 返回的封存键、ETag、字节数和租约取回对象，并在读取时执行 20,000,000 字节上限。若调用方另有可信的上传 MIME 声明，可一并传入以核对真实格式。

- 处理结果的 `full` 和 `thumb` 各有 `bytes` 及 `metadata`。元信息包含 `mime`、实际 `sizeBytes` 及派生字节的 SHA-256 小写十六进制 `contentDigest`。
- 使用认领返回的两个派生键分别保存字节。两份都写入后，将 `{ full: full.metadata, thumb: thumb.metadata }` 交给 `commitDerivation`。元信息会被持久化，字节仅交给对象存储。提交成功后使用同一份 `full` 派生对象及摘要发起审核。
- `MediaProcessingError` 继承领域的 `MediaError`。无效输入的 `code` 为 `MEDIA_INVALID`，`reason` 为 `invalid-size`、`invalid-mime`、`animated`、`damaged` 或 `decode-limit`。维护入口可用图片在当版中的序号组装 `{ field: 'imageIds', index, reason }`。执行预算或编码失败使用可重试的 `UNAVAILABLE` 和 `processing-failed`。日志只取稳定错误码、原因及耗时。

派生认领、持久化与审核使用既有业务契约。 [社区图片规格](../../../../openspec/changes/add-community-post-images/specs/community-post-images/spec.md) · [云交付设计](../../../../openspec/changes/add-mini-program-experience/cloud-delivery.md#私有上传审核与读图)

## 图片处理上限

- 按字节识别 JPEG、PNG 和静态 WebP，扫描容器边界并拒绝尾部拼接、损坏数据以及 APNG 和 WebP 动画。在完整解码前检查 2,400 万像素、单边 16,384 像素和最多四个通道，解码器按最严格的告警级别处理错误。每张图使用 20 秒处理预算，原生超时按 libvips 的进度检查生效，最终执行上限由函数超时兜底。维护实例最多并行处理两张图，函数内存和超时按最大样本的并行运行结果设置。
- 先应用 EXIF 方向和镜像，再转成 8 位 sRGB 像素重编码。JPEG 和无透明通道的 WebP 输出 JPEG，PNG 和带透明通道的 WebP 输出 PNG。EXIF、GPS、ICC、XMP、文本和原始文件名随源文件元数据一起移除。
- 大图先尝试原始分辨率。JPEG 用 4:4:4 色度采样及 92、84、76 的质量档。PNG 先做无损编码，再为不带透明通道的图片尝试调色板压缩。带透明通道的 PNG 始终以无损方式编码当前尺寸，保留每个输出像素的透明度。仍超出 5 MiB 时按原比例逐级缩小。缩略图短边最多 384 像素、长边最多 1,536 像素，小图沿用同尺寸派生。长截图保留原方向，全尺寸 PNG 的字形保留到像素级，直到需要压缩或缩放。
- 图片代理以原始二进制发送派生缓冲区。5 MiB 为 SCF Web 的 6 MB 正文上限留出余量，Base64 封装会扩大响应。

[Sharp 输入约束](https://sharp.pixelplumbing.com/api-constructor/) · [Sharp 输出与超时](https://sharp.pixelplumbing.com/api-output/) · [PNG 规范](https://www.w3.org/TR/png-3/) · [WebP 容器规范](https://developers.google.com/speed/webp/docs/riff_container) · [SCF Web 函数限制](https://cloud.tencent.com/document/product/583/56124#使用限制)

## 运行包与验收

定时入口使用 CloudBase V1 的 `Nodejs24.11`。Sharp 锁定为 `0.35.5`，Linux x64 glibc 的 libvips 包锁定为 `1.3.4`（libvips `8.18.7`）。预编译件要求 glibc ≥ 2.28 与 SSE4.2。将 `sharp` 保留为维护包的外部运行时依赖，保留整个 `node_modules` 的相对目录和两个 Linux 原生包。用维护运行包锁定同一版本，在干净的包目录安装目标架构依赖，并随 ZIP 提交。CloudBase 配置使用 `installDependency: false`。 [CloudBase V1 与定时触发器](https://docs.cloudbase.net/cloud-function/v2) · [运行时与安装配置](https://docs.cloudbase.net/cli-v1/functions/configs) · [Sharp 平台要求](https://sharp.pixelplumbing.com/install/) · [Node.js 24.11.1 Linux ABI](https://github.com/nodejs/node/blob/v24.11.1/BUILDING.md#official-binary-platforms-and-toolchains)

```sh
npm ci --omit=dev --include=optional --ignore-scripts --no-audit --no-fund \
  --os=linux --cpu=x64 --libc=glibc --registry=https://registry.npmjs.org
```

使用本目录锁文件在空目录交叉安装所得 `node_modules` 约 29.8 MiB，ZIP 约 11.7 MiB，含 npm 解析出的 WebAssembly 可选包。在本机 Linux 虚拟机中经 Rosetta 运行 Linux x64 Node.js 24.11.1 与 glibc 2.28，检查进程实际加载 `sharp-linux-x64-0.35.5.node` 和 `libvips-cpp.so.8.18.7`，并通过全部处理测试。

本地在 Node.js 24.11.1 下执行下列命令。测试夹具在内存生成，包含旋转镜像、透明像素、长截图字形、静态和动画、损坏、真实输入字节和解码尺寸边界，以及编码质量与字节限制。

```sh
npm ci --include=optional --ignore-scripts --registry=https://registry.npmjs.org
node --test tests/processing.test.ts
```

云上需验收最终维护包在目标 V1 实例的冷启动原生加载、包体积、两图并行的峰值内存与耗时、SCF 网关的直接二进制响应，以及真机全屏和审核侧的长截图可读性。检查可信封存对象最大输入和接近 5 MiB 的派生输出贯通整条链路。
