<div align="center">

# Qcloud COS Image Proxy

一个使用 `Hono` 来反代 腾讯云对象存储(COS) 且重写图片处理参数的轻量代理！

<p>
  <a href="https://github.com/PaiJi/qcloud-cos-image-proxy/tags"><img src="https://img.shields.io/github/v/tag/PaiJi/qcloud-cos-image-proxy?label=version&color=2563eb" alt="Version" /></a>
  <a href="https://github.com/PaiJi/qcloud-cos-image-proxy/actions/workflows/ci.yml"><img src="https://github.com/PaiJi/qcloud-cos-image-proxy/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/PaiJi/qcloud-cos-image-proxy/actions/workflows/docker-publish.yml"><img src="https://github.com/PaiJi/qcloud-cos-image-proxy/actions/workflows/docker-publish.yml/badge.svg" alt="DockerHub Publish" /></a>
  <a href="https://github.com/PaiJi/qcloud-cos-image-proxy/blob/main/LICENSE"><img src="https://img.shields.io/github/license/PaiJi/qcloud-cos-image-proxy" alt="License" /></a>
</p>

<p>
  <a href="https://hub.docker.com/r/paiji/qcloud-cos-image-proxy"><img src="https://img.shields.io/docker/image-size/paiji/qcloud-cos-image-proxy/latest?logo=docker&logoColor=white" alt="Docker Image Size" /></a>
  <a href="https://hub.docker.com/r/paiji/qcloud-cos-image-proxy"><img src="https://img.shields.io/docker/pulls/paiji/qcloud-cos-image-proxy?logo=docker&logoColor=white" alt="Docker Pulls" /></a>
  <a href="https://hub.docker.com/r/paiji/qcloud-cos-image-proxy"><img src="https://img.shields.io/docker/stars/paiji/qcloud-cos-image-proxy?logo=docker&logoColor=white" alt="Docker Stars" /></a>
</p>

</div>

## 核心特性

- **内网免回源**：利用腾讯云同地域 CVM、轻量云与 COS [内网传输](https://cloud.tencent.com/document/product/436/56556)免回源费用，节约带宽成本。
- **猴子也能看懂的图片处理参数:** 用 `?w=300&h=200&q=85&f=webp` 替代冗长的 `imageMogr2/...` 语法。

- **COS 优先 + 本地 `sharp` 兜底**：如果 COS 处理失败，自动使用本地 `sharp` 兜底压缩，防止流量和带宽爆炸！
- **本地磁盘持久化缓存**：自动缓存 COS 与 `sharp` 处理后的图片，命中直接返回并支持 `If-None-Match` → `304`；支持挂载持久卷跨重启保留，超出容量按 LRU 自动淘汰。

- **可观测性开箱即用**：输出结构化日志（适配 VictoriaLogs / Loki）、可选Prometheus `/metrics` 指标以及 Sentry 集成。

## Docker 部署

### Docker Run

```bash
docker pull paiji/qcloud-cos-image-proxy:latest

docker run -d \
  --name qcloud-cos-image-proxy \
  --restart unless-stopped \
  -p 3000:3000 \
  -e BUCKET_URL=your-bucket-name.cos.region.myqcloud.com \
  -e COS_SECRET_ID=your-cos-secret-id \
  -e COS_SECRET_KEY=your-cos-secret-key \
  -e DEFAULT_FORMAT=webp \
  -e DEFAULT_QUALITY=85 \
  -e CACHE_DIR=/data/cache \
  -v cos_image_cache:/data/cache \
  paiji/qcloud-cos-image-proxy:latest
```

### Docker Compose

```yaml
services:
  cos-image-proxy:
    image: paiji/qcloud-cos-image-proxy:latest
    restart: unless-stopped
    ports:
      - "3000:3000"
      # 可选：仅本机回环暴露 Prometheus /metrics
      - "127.0.0.1:9091:9091"
    environment:
      - TZ=Asia/Shanghai
      - BUCKET_URL=your-bucket-name.cos.region.myqcloud.com
      - COS_SECRET_ID=${COS_SECRET_ID}
      - COS_SECRET_KEY=${COS_SECRET_KEY}
      - DEFAULT_FORMAT=webp
      - DEFAULT_QUALITY=85
      - CACHE_DIR=/data/cache
      - CACHE_MAX_SIZE_MB=2048
      - METRICS_PORT=9091
    volumes:
      - cos_image_cache:/data/cache
    logging:
      driver: json-file
      options:
        max-size: 10m
        max-file: "5"

volumes:
  cos_image_cache:
```

启动命令：

```bash
docker compose up -d
```

### 环境变量说明

| 变量                         | 必填 | 默认值                 | 说明                                                                                                                                                  |
| ---------------------------- | ---- | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BUCKET_URL`                 | 是   | -                      | COS 存储桶域名（仅主机名，不含 `https://`）                                                                                                           |
| `COS_SECRET_ID`              | 是   | -                      | 腾讯云 COS SecretId（建议仅授予目标桶只读 `GetObject` 权限）                                                                                          |
| `COS_SECRET_KEY`             | 是   | -                      | 腾讯云 COS SecretKey                                                                                                                                  |
| `DEFAULT_FORMAT`             | 否   | -                      | 默认输出图片格式（Docker 镜像默认为 `webp`）                                                                                                          |
| `DEFAULT_QUALITY`            | 否   | -                      | 默认压缩质量 `0`–`100`（Docker 镜像默认为 `85`，同时作用于 COS 质量参数与本地兜底压缩）                                                               |
| `ALLOW_PAID_FEATURES`        | 否   | `true`                 | 设为 `false` 时禁用付费功能（`q=auto` 极智压缩及 `avif`/`heif`/`heic`/`tif`/`tiff`/`bmp` 等格式），仅允许免费基础格式 `jpg`/`jpeg`/`png`/`gif`/`webp` |
| `ENABLE_LOCAL_FALLBACK`      | 否   | `true`                 | 是否启用本地 `sharp` 兜底压缩（仅当 COS 返回格式未生效或体积超过阈值时触发）                                                                          |
| `FALLBACK_SIZE_THRESHOLD_MB` | 否   | `2`                    | 触发本地兜底压缩的响应体积阈值（MB）                                                                                                                  |
| `FALLBACK_MAX_INPUT_MB`      | 否   | `50`                   | 本地兜底允许拉取的最大原图体积（MB），超过直接返回 `413` 防止撑爆内存                                                                                 |
| `FALLBACK_MAX_CONCURRENCY`   | 否   | `4`                    | 本地兜底压缩的最大并发任务数（`1`–`64`，排队满时返回 `503`）                                                                                          |
| `ENABLE_DISK_CACHE`          | 否   | `true`                 | 是否启用本地磁盘 LRU + TTL 缓存                                                                                                                       |
| `CACHE_DIR`                  | 否   | `/tmp/cos-image-cache` | 本地磁盘缓存目录（Docker 生产建议挂载持久卷至 `/data/cache`）                                                                                         |
| `CACHE_MAX_SIZE_MB`          | 否   | `2048`                 | 本地磁盘缓存最大容量（MB），超出后按 LRU 自动淘汰                                                                                                     |
| `CACHE_TTL_HOURS`            | 否   | `168`                  | 缓存过期时间（小时，默认 7 天）                                                                                                                       |
| `CACHE_MAX_ENTRY_MB`         | 否   | `10`                   | 允许写入缓存的单张图片体积上限（MB）                                                                                                                  |
| `ENABLE_COS_COMPRESSION_METRICS` | 否 | `true`               | 是否在 COS 缓存未命中时异步发一次轻量 `HEAD` 请求统计原图体积与 COS 真实压缩率（零流量下载、0ms 延迟影响）                                            |
| `LOG_LEVEL`                  | 否   | `info`                 | Pino 结构化 JSON 日志级别（`debug`/`info`/`warn`/`error`），兼容 VictoriaLogs / Loki                                                                  |
| `METRICS_PORT`               | 否   | -                      | 可选独立 Prometheus `/metrics` 端口（如 `9091`），建议仅映射至 `127.0.0.1` 供内网抓取                                                                 |
| `PORT`                       | 否   | `3000`                 | 服务监听端口                                                                                                                                          |
| `SENTRY_DSN`                 | 否   | -                      | 可选 Sentry DSN                                                                                                                                       |

## 使用说明

服务启动后，可以通过以下方式访问图片（不被识别的参数会被忽略，非法参数会返回 `400`）：

- 默认优化：`http://localhost:3000/path/to/image.png`
- 缩放：`http://localhost:3000/path/to/image.jpg?w=300`
- 质量压缩：`http://localhost:3000/path/to/image.jpg?q=85`
- 格式转换：`http://localhost:3000/path/to/image.jpg?f=webp`
- 组合参数：`http://localhost:3000/path/to/image.jpg?w=300&h=200&dependOn=width&q=85&f=webp`

### URL 参数说明

| 参数       | 取值范围             | 说明                                                                                                                                           |
| ---------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `w`        | `1`–`10000`          | 目标宽度（px），对应 COS [缩放文档](https://cloud.tencent.com/document/product/436/113295)                                                     |
| `h`        | `1`–`10000`          | 目标高度（px）                                                                                                                                 |
| `dependOn` | `width` \| `height`  | 同时传 `w` 和 `h` 时的等比缩放基准（默认 `height`）                                                                                            |
| `q`        | `0`–`100` 或 `auto`  | 绝对质量压缩，对应 COS [质量变换文档](https://cloud.tencent.com/document/product/436/113300)；`q=auto` 为极智压缩（付费）                      |
| `f`        | 允许的图片格式白名单 | 输出格式，对应 COS [格式转换文档](https://cloud.tencent.com/document/product/436/49259)（免费推荐 `webp`/`jpg`，`avif`/`heif` 为付费高级压缩） |

### 调试与可观测性

- **响应头标识**：
  - `X-Image-Processor`：`cos`（COS 数据万象直出）或 `sharp-fallback`（本地 `sharp` 兜底压缩）
  - `X-Image-Cache`：`HIT`（命中磁盘缓存）、`MISS`（回源处理）或 `BYPASS`（未启用缓存 / `HEAD` / `Range` 请求）
- **结构化日志**：输出单行 JSON（含 `msg`、`level`、`request_id`、`method`、`path`、`status`、`duration_ms`、`processor`、`cache_status`、`response_bytes`、`oversized` 及 COS 压缩率采样日志 `cos_compression_measured`），可直接对接 Alloy + VictoriaLogs / Loki。
- **Prometheus 指标**：设置 `METRICS_PORT` 后，在 `http://127.0.0.1:<METRICS_PORT>/metrics` 暴露 Node.js 运行指标及 `image_proxy_requests_total`、`image_proxy_request_duration_seconds`、`image_proxy_response_bytes`、`image_proxy_oversized_responses_total`、`image_proxy_cos_bytes_*`、`image_proxy_fallback_*`、`image_proxy_cache_*` 等业务指标。

## 本地开发

需要 Node.js 24（见 `.nvmrc`）和 Corepack：

```bash
corepack enable
# 安装依赖
yarn
# 开发（原生加载 .env 并监听热重载）
yarn dev
# 类型检查
yarn typecheck
# 代码检查（Biome lint + format）
yarn lint
# 自动格式化
yarn format
# 运行单元测试（Node 原生 node --test）
yarn test
# 启动
yarn start
```
