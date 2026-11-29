# Qcloud COS Image Proxy

![Docker Image Size (latest by date)](https://img.shields.io/docker/image-size/paiji/qcloud-cos-image-proxy/latest)
![Docker Pulls](https://img.shields.io/docker/pulls/paiji/qcloud-cos-image-proxy)
![Docker Stars](https://img.shields.io/docker/stars/paiji/qcloud-cos-image-proxy)
[![DockerHub Publish](https://github.com/PaiJi/qcloud-cos-image-proxy/actions/workflows/docker-publish.yml/badge.svg)](https://github.com/PaiJi/qcloud-cos-image-proxy/actions/workflows/docker-publish.yml)

一个使用 `Hono` 来反代 腾讯云对象存储(COS) 且重写图片处理参数的轻量工具。

## 好处都有啥

- 利用腾讯云 同地域 CVM、轻量云、COS [内网传输](https://cloud.tencent.com/document/product/436/56556)免回源费用，节约成本
- 猴子也能看懂的图片处理参数

## Docker 部署

```bash
docker pull paiji/qcloud-cos-image-proxy:latest

docker run -d \
  --name qcloud-cos-image-proxy \
  -p 3000:3000 \
  -e BUCKET_URL=your-bucket-name.cos.region.myqcloud.com \
  -e COS_SECRET_ID=your-cos-secret-id \
  -e COS_SECRET_KEY=your-cos-secret-key \
  -e SENTRY_DSN=your-sentry-dsn \
  -e DEFAULT_FORMAT=webp \
  -e ALLOW_PAID_FEATURES=true \
  -e PORT=3000 \
  paiji/qcloud-cos-image-proxy:latest
```

### Docker Compose 部署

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

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `BUCKET_URL` | 是 | - | COS 存储桶域名（仅主机名，不含 `https://`） |
| `COS_SECRET_ID` | 是 | - | 腾讯云 COS SecretId（建议仅授予目标桶只读 `GetObject` 权限） |
| `COS_SECRET_KEY` | 是 | - | 腾讯云 COS SecretKey |
| `DEFAULT_FORMAT` | 否 | - | 默认输出图片格式（Docker 镜像默认为 `webp`） |
| `DEFAULT_QUALITY` | 否 | - | 默认压缩质量 `0`–`100`（Docker 镜像默认为 `85`，同时作用于 COS 质量参数与本地兜底压缩） |
| `ALLOW_PAID_FEATURES` | 否 | `true` | 设为 `false` 时禁用付费功能（`q=auto` 极智压缩及 `avif`/`heif`/`heic`/`tif`/`tiff`/`bmp` 等格式），仅允许免费基础格式 `jpg`/`jpeg`/`png`/`gif`/`webp` |
| `ENABLE_LOCAL_FALLBACK` | 否 | `true` | 是否启用本地 `sharp` 兜底压缩（仅当 COS 返回格式未生效或体积超过阈值时触发；响应头 `X-Image-Processor` 可区分 `cos` 与 `sharp-fallback`） |
| `FALLBACK_SIZE_THRESHOLD_MB` | 否 | `2` | 触发本地兜底压缩的响应体积阈值（MB） |
| `FALLBACK_MAX_INPUT_MB` | 否 | `50` | 本地兜底允许拉取的最大原图体积（MB），超过直接返回 `413` 防止撑爆内存 |
| `FALLBACK_MAX_CONCURRENCY` | 否 | `4` | 本地兜底压缩的最大并发任务数（`1`–`64`） |
| `ENABLE_DISK_CACHE` | 否 | `true` | 是否启用本地磁盘 LRU + TTL 缓存（响应头 `X-Image-Cache` 标识 `HIT`/`MISS`/`BYPASS`） |
| `CACHE_DIR` | 否 | `/tmp/cos-image-cache` | 本地磁盘缓存目录（Docker 生产建议挂载持久卷） |
| `CACHE_MAX_SIZE_MB` | 否 | `2048` | 本地磁盘缓存最大容量（MB），超出后按 LRU 自动淘汰 |
| `CACHE_TTL_HOURS` | 否 | `168` | 缓存过期时间（小时，默认 7 天） |
| `CACHE_MAX_ENTRY_MB` | 否 | `10` | 允许写入缓存的单张图片体积上限（MB） |
| `LOG_LEVEL` | 否 | `info` | Pino 结构化 JSON 日志级别（`debug`/`info`/`warn`/`error`），兼容 VictoriaLogs / Loki |
| `METRICS_PORT` | 否 | - | 可选独立 Prometheus `/metrics` 端口（如 `9091`），建议仅映射至 `127.0.0.1` 供 VictoriaMetrics / Prometheus 内网抓取 |
| `PORT` | 否 | `3000` | 服务监听端口 |
| `SENTRY_DSN` | 否 | - | Sentry DSN |

## 使用说明

服务启动后，可以通过以下方式访问图片：

- 原图：`http://localhost:3000/path/to/image.jpg`
- 缩放：`http://localhost:3000/path/to/image.jpg?w=300`
- 质量压缩：`http://localhost:3000/path/to/image.jpg?q=80`
- 格式转换：`http://localhost:3000/path/to/image.jpg?f=webp`
- 组合参数：`http://localhost:3000/path/to/image.jpg?w=300&q=80&f=webp`

### 使用说明

#### 原图

##### 默认行为

任何不被本工具识别的参数，都会被忽略，不会传递到上游。

#### 缩放

[腾讯云文档](https://cloud.tencent.com/document/product/436/113295)
当前支持 `/thumbnail/<Width>x` 和 `/thumbnail/x<Height>` 以及 `/thumbnail/<Width>x<Height>` `/thumbnail/!<Width>x<Height>r`共 4 种参数。

```bash
http://localhost:3000/path/to/image.jpg?w=300
http://localhost:3000/path/to/image.jpg?h=300
http://localhost:3000/path/to/image.jpg?w=300&h=300
http://localhost:3000/path/to/image.jpg?w=300&h=300&dependOn=width
http://localhost:3000/path/to/image.jpg?w=300&h=300&dependOn=height
```

##### 默认行为

- 如果转换失败，则返回原图

#### 质量压缩

[腾讯云文档](https://cloud.tencent.com/document/product/436/113300)
当前只支持 `/quality/<Quality>` 绝对质量，不支持相对质量。
当 `q=auto` 时，实际使用的功能为 极智压缩，请注意在后台开启相关开关，同时此功能为付费功能，请注意账单。

```bash
http://localhost:3000/path/to/image.jpg?q=80
http://localhost:3000/path/to/image.jpg?q=auto
```

##### 默认行为

- 如果转换失败，则返回原图
- 如果转换后体积比原图还大，直接返回原图

#### 格式转换

[腾讯云文档](https://cloud.tencent.com/document/product/436/49259)

将图片转换为 AVIF、HEIF、TPG、ASTC 等格式时，需要开通 COS 桶的图片高级压缩功能，并且这是付费功能，请注意账单。
不想付钱的话，就转换为 webp 格式，这个格式的压缩属于 基础图片处理，费用较低。

```bash
http://localhost:3000/path/to/image.jpg?f=webp
http://localhost:3000/path/to/image.jpg?f=avif
http://localhost:3000/path/to/image.jpg?f=jpeg
```

##### 默认行为

- 无视转换错误，如果转换失败，则返回原图

## 开发

```bash
corepack enable
# 安装依赖
yarn
# 开发
yarn dev
# 类型检查
yarn typecheck
# 代码检查（Biome lint + format）
yarn lint
# 自动格式化
yarn format
# 运行测试
yarn test
# 启动
yarn start
```
