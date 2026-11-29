import "#instrument.ts";

import { serve } from "@hono/node-server";
import * as Sentry from "@sentry/node";
import type COS from "cos-nodejs-sdk-v5";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { requestId } from "hono/request-id";
import {
  ALL_OUTPUT_FORMAT_SET,
  DEFAULT_CACHE_DIR,
  DEFAULT_CACHE_MAX_ENTRY_MB,
  DEFAULT_CACHE_MAX_SIZE_MB,
  DEFAULT_CACHE_TTL_HOURS,
  DEFAULT_FALLBACK_MAX_CONCURRENCY,
  DEFAULT_FALLBACK_MAX_INPUT_MB,
  DEFAULT_FALLBACK_QUALITY,
  DEFAULT_FALLBACK_SIZE_THRESHOLD_MB,
  FREE_OUTPUT_FORMAT_SET,
  MAX_IMAGE_QUALITY,
} from "#const/image.ts";
import packageJson from "#package.json" with { type: "json" };
import {
  buildCOSQuery,
  fetchCOSObject,
  parseImageParams,
  validatePathname,
} from "#polyfills/cos.ts";
import { ConcurrencyLimiter } from "#polyfills/sharp-fallback.ts";
import { DiskImageCache } from "#utils/disk-cache.ts";
import { logger } from "#utils/logger.ts";
import {
  cacheBytesGauge,
  cacheEntriesGauge,
  cacheEvictionsTotal,
  fallbackActiveGauge,
  fallbackQueuedGauge,
  httpRequestDurationSeconds,
  httpRequestsTotal,
  oversizedResponsesTotal,
  responseBytesTotal,
  responseSizeBytes,
  startMetricsServer,
} from "#utils/metrics.ts";

const { version } = packageJson;

function validateStartupConfig() {
  const requiredVars = [
    "BUCKET_URL",
    "COS_SECRET_ID",
    "COS_SECRET_KEY",
  ] as const;
  const missing = requiredVars.filter((key) => !process.env[key]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variables: ${missing.join(", ")}`,
    );
  }

  const bucketUrl = (process.env.BUCKET_URL ?? "").trim();
  if (
    bucketUrl.includes("://") ||
    bucketUrl.includes("/") ||
    /\s/.test(bucketUrl)
  ) {
    throw new Error(
      `Invalid BUCKET_URL '${bucketUrl}': expected hostname only (e.g. 'bucket-123456.cos.ap-shanghai.myqcloud.com').`,
    );
  }

  const allowPaidFeatures =
    process.env.ALLOW_PAID_FEATURES?.toLowerCase() !== "false";

  const rawDefaultFormat = process.env.DEFAULT_FORMAT?.trim().toLowerCase();
  const defaultFormat = rawDefaultFormat || null;
  if (defaultFormat) {
    const allowedFormats = allowPaidFeatures
      ? ALL_OUTPUT_FORMAT_SET
      : FREE_OUTPUT_FORMAT_SET;
    if (!allowedFormats.has(defaultFormat)) {
      throw new Error(
        `Invalid or disallowed DEFAULT_FORMAT '${defaultFormat}' (ALLOW_PAID_FEATURES=${allowPaidFeatures}).`,
      );
    }
  }

  const rawDefaultQuality = process.env.DEFAULT_QUALITY?.trim();
  let defaultQuality: string | null = null;
  if (rawDefaultQuality) {
    if (
      !/^(0|[1-9]\d*)$/.test(rawDefaultQuality) ||
      Number(rawDefaultQuality) > MAX_IMAGE_QUALITY
    ) {
      throw new Error(
        `Invalid DEFAULT_QUALITY '${rawDefaultQuality}': must be an integer 0..${MAX_IMAGE_QUALITY}.`,
      );
    }
    defaultQuality = rawDefaultQuality;
  }

  const enableLocalFallback =
    process.env.ENABLE_LOCAL_FALLBACK?.toLowerCase() !== "false";

  const rawSizeThresholdMb = process.env.FALLBACK_SIZE_THRESHOLD_MB?.trim();
  const fallbackSizeThresholdMb = rawSizeThresholdMb
    ? Number(rawSizeThresholdMb)
    : DEFAULT_FALLBACK_SIZE_THRESHOLD_MB;
  if (
    !Number.isFinite(fallbackSizeThresholdMb) ||
    fallbackSizeThresholdMb <= 0
  ) {
    throw new Error(
      `Invalid FALLBACK_SIZE_THRESHOLD_MB '${rawSizeThresholdMb}': must be a positive number.`,
    );
  }

  const rawMaxInputMb = process.env.FALLBACK_MAX_INPUT_MB?.trim();
  const fallbackMaxInputMb = rawMaxInputMb
    ? Number(rawMaxInputMb)
    : DEFAULT_FALLBACK_MAX_INPUT_MB;
  if (!Number.isFinite(fallbackMaxInputMb) || fallbackMaxInputMb <= 0) {
    throw new Error(
      `Invalid FALLBACK_MAX_INPUT_MB '${rawMaxInputMb}': must be a positive number.`,
    );
  }

  const rawMaxConcurrency = process.env.FALLBACK_MAX_CONCURRENCY?.trim();
  const fallbackMaxConcurrency = rawMaxConcurrency
    ? Number(rawMaxConcurrency)
    : DEFAULT_FALLBACK_MAX_CONCURRENCY;
  if (
    !Number.isInteger(fallbackMaxConcurrency) ||
    fallbackMaxConcurrency < 1 ||
    fallbackMaxConcurrency > 64
  ) {
    throw new Error(
      `Invalid FALLBACK_MAX_CONCURRENCY '${rawMaxConcurrency}': must be an integer 1..64.`,
    );
  }

  const enableDiskCache =
    process.env.ENABLE_DISK_CACHE?.toLowerCase() !== "false";
  const enableCosCompressionMetrics =
    process.env.ENABLE_COS_COMPRESSION_METRICS?.toLowerCase() !== "false";
  const cacheDir = process.env.CACHE_DIR?.trim() || DEFAULT_CACHE_DIR;

  const rawCacheMaxSizeMb = process.env.CACHE_MAX_SIZE_MB?.trim();
  const cacheMaxSizeMb = rawCacheMaxSizeMb
    ? Number(rawCacheMaxSizeMb)
    : DEFAULT_CACHE_MAX_SIZE_MB;
  if (!Number.isFinite(cacheMaxSizeMb) || cacheMaxSizeMb <= 0) {
    throw new Error(
      `Invalid CACHE_MAX_SIZE_MB '${rawCacheMaxSizeMb}': must be a positive number.`,
    );
  }

  const rawCacheTtlHours = process.env.CACHE_TTL_HOURS?.trim();
  const cacheTtlHours = rawCacheTtlHours
    ? Number(rawCacheTtlHours)
    : DEFAULT_CACHE_TTL_HOURS;
  if (!Number.isFinite(cacheTtlHours) || cacheTtlHours <= 0) {
    throw new Error(
      `Invalid CACHE_TTL_HOURS '${rawCacheTtlHours}': must be a positive number.`,
    );
  }

  const rawCacheMaxEntryMb = process.env.CACHE_MAX_ENTRY_MB?.trim();
  const cacheMaxEntryMb = rawCacheMaxEntryMb
    ? Number(rawCacheMaxEntryMb)
    : DEFAULT_CACHE_MAX_ENTRY_MB;
  if (!Number.isFinite(cacheMaxEntryMb) || cacheMaxEntryMb <= 0) {
    throw new Error(
      `Invalid CACHE_MAX_ENTRY_MB '${rawCacheMaxEntryMb}': must be a positive number.`,
    );
  }

  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT '${rawPort}': must be an integer 1..65535.`);
  }

  const rawMetricsPort = process.env.METRICS_PORT?.trim();
  let metricsPort: number | null = null;
  if (rawMetricsPort) {
    const parsedMetricsPort = Number(rawMetricsPort);
    if (
      !Number.isInteger(parsedMetricsPort) ||
      parsedMetricsPort < 1 ||
      parsedMetricsPort > 65535 ||
      parsedMetricsPort === port
    ) {
      throw new Error(
        `Invalid METRICS_PORT '${rawMetricsPort}': must be an integer 1..65535 and different from PORT (${port}).`,
      );
    }
    metricsPort = parsedMetricsPort;
  }

  return {
    bucketUrl,
    allowPaidFeatures,
    defaultFormat,
    defaultQuality,
    enableLocalFallback,
    fallbackSizeThresholdBytes: Math.round(
      fallbackSizeThresholdMb * 1024 * 1024,
    ),
    fallbackMaxInputBytes: Math.round(fallbackMaxInputMb * 1024 * 1024),
    fallbackQuality: defaultQuality
      ? Math.max(1, Number(defaultQuality))
      : DEFAULT_FALLBACK_QUALITY,
    fallbackMaxConcurrency,
    enableDiskCache,
    enableCosCompressionMetrics,
    cacheDir,
    cacheMaxBytes: Math.round(cacheMaxSizeMb * 1024 * 1024),
    cacheTtlMs: Math.round(cacheTtlHours * 3600 * 1000),
    cacheMaxEntryBytes: Math.round(cacheMaxEntryMb * 1024 * 1024),
    port,
    metricsPort,
  };
}

const config = validateStartupConfig();
const fallbackLimiter = new ConcurrencyLimiter(
  config.fallbackMaxConcurrency,
  config.fallbackMaxConcurrency * 4,
  (active, queued) => {
    fallbackActiveGauge.set(active);
    fallbackQueuedGauge.set(queued);
  },
);

let diskCache: DiskImageCache | null = null;
if (config.enableDiskCache) {
  const candidate = new DiskImageCache({
    dir: config.cacheDir,
    maxBytes: config.cacheMaxBytes,
    ttlMs: config.cacheTtlMs,
    maxEntryBytes: config.cacheMaxEntryBytes,
    hooks: {
      onStatsChange({ bytes, entries }) {
        cacheBytesGauge.set(bytes);
        cacheEntriesGauge.set(entries);
      },
      onEvict(reason) {
        cacheEvictionsTotal.inc({ reason });
      },
    },
  });
  try {
    await candidate.init();
    diskCache = candidate;
  } catch (err) {
    logger.error(
      { err, cache_dir: config.cacheDir },
      "Failed to initialize disk cache; continuing without local disk cache",
    );
  }
}

const app = new Hono();

app.use(
  "*",
  cors({
    origin: "*",
  }),
);

app.use("*", requestId());

app.use("*", async (c, next) => {
  const start = performance.now();
  await next();

  const durationMs = Math.round(performance.now() - start);
  const status = c.res.status;
  const method = c.req.method;
  const path = c.req.path;
  const processor = c.res.headers.get("X-Image-Processor") || "direct";
  const statusClass = `${Math.floor(status / 100)}xx`;

  httpRequestsTotal.inc({ method, status: String(status), processor });
  httpRequestDurationSeconds.observe(
    { processor, status_class: statusClass },
    durationMs / 1000,
  );

  const rawQuery = new URL(c.req.url).search.slice(0, 256);
  const contentLength = c.res.headers.get("content-length");
  const responseBytes =
    contentLength !== null && Number.isFinite(Number(contentLength))
      ? Number(contentLength)
      : undefined;
  const cacheStatus = c.res.headers.get("X-Image-Cache") ?? undefined;
  const isOversized =
    status === 200 &&
    processor !== "direct" &&
    responseBytes !== undefined &&
    responseBytes > config.fallbackSizeThresholdBytes;

  if (
    status === 200 &&
    processor !== "direct" &&
    responseBytes !== undefined &&
    responseBytes >= 0
  ) {
    const sizeLabels = {
      processor,
      cache_status: (cacheStatus ?? "BYPASS").toLowerCase(),
    };
    responseSizeBytes.observe(sizeLabels, responseBytes);
    responseBytesTotal.inc(sizeLabels, responseBytes);
    if (isOversized) {
      oversizedResponsesTotal.inc(sizeLabels);
    }
  }

  const forwardedFor = c.req.header("x-forwarded-for");
  const clientIp =
    forwardedFor?.split(",")[0]?.trim() ||
    c.req.header("x-real-ip") ||
    undefined;

  const logPayload = {
    request_id: c.get("requestId"),
    method,
    path,
    query: rawQuery || undefined,
    status,
    duration_ms: durationMs,
    processor,
    cache_status: cacheStatus,
    response_bytes: responseBytes,
    oversized: isOversized || undefined,
    client_ip: clientIp,
    user_agent: c.req.header("user-agent")?.slice(0, 256),
  };

  if (path === "/health") {
    logger.debug(logPayload, "http_request");
  } else if (status >= 500) {
    logger.error(logPayload, "http_request");
  } else if (status >= 400) {
    logger.warn(logPayload, "http_request");
  } else {
    logger.info(logPayload, "http_request");
  }
});

app.get("/", (c) => {
  return c.json({
    message: "Welcome to COS image proxy.",
    requestId: c.get("requestId"),
    version: version,
  });
});

app.get("/health", (c) => {
  return c.json({
    message: "OK",
    requestId: c.get("requestId"),
    version: version,
  });
});

app.get("*", async (c) => {
  const originUrl = new URL(c.req.url);
  const originPathname = originUrl.pathname;

  const pathValidation = validatePathname(originPathname);
  if (!pathValidation.ok) {
    return c.notFound();
  }

  const parsedParams = parseImageParams(originUrl.searchParams, {
    defaultFormat: config.defaultFormat,
    defaultQuality: config.defaultQuality,
    allowPaidFeatures: config.allowPaidFeatures,
  });
  if (!parsedParams.ok) {
    return c.json(
      {
        message: parsedParams.error,
        requestId: c.get("requestId"),
        version,
      },
      400,
    );
  }

  const { queryString, queryRecord } = buildCOSQuery(parsedParams.params);
  const originalUrl = `https://${config.bucketUrl}${originPathname}`;
  const upstreamUrl = queryString
    ? `${originalUrl}?${queryString}`
    : originalUrl;

  return fetchCOSObject({
    url: upstreamUrl,
    originalUrl,
    method: c.req.method as COS.Method,
    objectKey: pathValidation.decodedPathname,
    queryRecord,
    ext: pathValidation.ext,
    params: parsedParams.params,
    fallback: {
      enabled: config.enableLocalFallback,
      sizeThresholdBytes: config.fallbackSizeThresholdBytes,
      maxInputBytes: config.fallbackMaxInputBytes,
      defaultQuality: config.fallbackQuality,
      limiter: fallbackLimiter,
    },
    cache: diskCache
      ? { instance: diskCache, maxEntryBytes: config.cacheMaxEntryBytes }
      : null,
    enableCosCompressionMetrics: config.enableCosCompressionMetrics,
    version,
    c,
  });
});

app.notFound((c) => {
  return c.json(
    {
      message: "Your visit URL is not exist or not a valid URL.",
      url: c.req.path,
      method: c.req.method,
      requestId: c.get("requestId"),
      version: version,
    },
    404,
  );
});

app.onError((err, c) => {
  // Report _all_ unhandled errors.
  Sentry.captureException(err);
  logger.error(
    {
      err,
      request_id: c.get("requestId"),
      method: c.req.method,
      path: c.req.path,
    },
    "Unhandled request error",
  );
  if (err instanceof HTTPException) {
    return err.getResponse();
  }
  return c.json({ error: "Internal server error" }, 500);
});

logger.info(
  {
    port: config.port,
    metrics_port: config.metricsPort,
    default_format: config.defaultFormat,
    default_quality: config.defaultQuality,
    allow_paid_features: config.allowPaidFeatures,
    enable_local_fallback: config.enableLocalFallback,
    enable_disk_cache: Boolean(diskCache),
    cache_dir: diskCache ? config.cacheDir : null,
  },
  "Qcloud COS image proxy starting",
);

const server = serve({
  fetch: app.fetch,
  port: config.port,
});

const metricsServer = config.metricsPort
  ? startMetricsServer(config.metricsPort)
  : null;

function shutdown(signal: string) {
  logger.info({ signal }, "Shutting down gracefully");
  metricsServer?.close();
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
