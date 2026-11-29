import COS from "cos-nodejs-sdk-v5";
import type { Context, Env } from "hono";
import { env } from "hono/adapter";
import type { BlankInput } from "hono/types";
import {
  ALL_OUTPUT_FORMAT_SET,
  ALLOWED_SOURCE_EXTENSIONS,
  FREE_OUTPUT_FORMAT_SET,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_QUALITY,
  UPSTREAM_TIMEOUT_MS,
} from "#const/image.ts";
import {
  type ConcurrencyLimiter,
  compressImageLocally,
  InputPixelsTooLargeError,
  PayloadTooLargeError,
  QueueFullError,
  RequestAbortedError,
  readBodyWithLimit,
  Singleflight,
  shouldTriggerLocalFallback,
} from "#polyfills/sharp-fallback.ts";
import type { NodeJSEnv } from "#types/env.ts";
import { buildCacheKey, type DiskImageCache } from "#utils/disk-cache.ts";
import { logger } from "#utils/logger.ts";
import {
  cacheRequestsTotal,
  cosBytesInTotal,
  cosBytesOutTotal,
  cosCompressionSamplesTotal,
  fallbackBytesInTotal,
  fallbackBytesOutTotal,
  fallbackDurationSeconds,
  fallbackJobsTotal,
} from "#utils/metrics.ts";

const POSITIVE_INT_REGEX = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_REGEX = /^(0|[1-9]\d*)$/;

function hasControlChars(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const FORWARDED_REQUEST_HEADERS = [
  "if-none-match",
  "if-modified-since",
  "range",
  "if-range",
] as const;

const FORWARDED_RESPONSE_HEADERS = [
  "content-type",
  "content-length",
  "etag",
  "last-modified",
  "cache-control",
  "expires",
  "accept-ranges",
  "content-range",
  "age",
  "date",
] as const;

export type ValidatedPathname =
  | { ok: true; decodedPathname: string; ext: string }
  | { ok: false; reason: string };

export function validatePathname(pathname: string): ValidatedPathname {
  if (
    !pathname?.startsWith("/") ||
    pathname.endsWith("/") ||
    pathname.includes("\\") ||
    hasControlChars(pathname)
  ) {
    return { ok: false, reason: "Invalid path" };
  }

  let decodedPathname: string;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return { ok: false, reason: "Malformed URL encoding" };
  }

  if (decodedPathname.includes("\\") || hasControlChars(decodedPathname)) {
    return { ok: false, reason: "Invalid characters in path" };
  }

  const segments = decodedPathname.split("/").slice(1);
  if (
    segments.length === 0 ||
    segments.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    return { ok: false, reason: "Invalid path segment" };
  }

  const filename = segments[segments.length - 1];
  const lastDot = filename.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === filename.length - 1) {
    return { ok: false, reason: "Missing file extension" };
  }

  const ext = filename.slice(lastDot + 1).toLowerCase();
  if (!ALLOWED_SOURCE_EXTENSIONS.has(ext)) {
    return { ok: false, reason: "Unsupported file extension" };
  }

  return { ok: true, decodedPathname, ext };
}

export type ImageParams = {
  width: string | null;
  height: string | null;
  quality: string | null;
  format: string | null;
  dependOn: "width" | "height" | undefined;
};

export type ParsedImageParams =
  | { ok: true; params: ImageParams }
  | { ok: false; error: string };

export function parseImageParams(
  searchParams: URLSearchParams,
  options: {
    defaultFormat: string | null;
    defaultQuality?: string | null;
    allowPaidFeatures: boolean;
  },
): ParsedImageParams {
  const { defaultFormat, defaultQuality = null, allowPaidFeatures } = options;
  const allowedFormats = allowPaidFeatures
    ? ALL_OUTPUT_FORMAT_SET
    : FREE_OUTPUT_FORMAT_SET;

  let width: string | null = null;
  if (searchParams.has("w")) {
    const rawW = searchParams.get("w") ?? "";
    if (!POSITIVE_INT_REGEX.test(rawW) || Number(rawW) > MAX_IMAGE_DIMENSION) {
      return {
        ok: false,
        error: `Invalid 'w' parameter: must be an integer between 1 and ${MAX_IMAGE_DIMENSION}.`,
      };
    }
    width = rawW;
  }

  let height: string | null = null;
  if (searchParams.has("h")) {
    const rawH = searchParams.get("h") ?? "";
    if (!POSITIVE_INT_REGEX.test(rawH) || Number(rawH) > MAX_IMAGE_DIMENSION) {
      return {
        ok: false,
        error: `Invalid 'h' parameter: must be an integer between 1 and ${MAX_IMAGE_DIMENSION}.`,
      };
    }
    height = rawH;
  }

  let quality: string | null = defaultQuality;
  if (searchParams.has("q")) {
    const rawQ = searchParams.get("q") ?? "";
    if (rawQ.toLowerCase() === "auto") {
      if (!allowPaidFeatures) {
        return {
          ok: false,
          error: "Parameter 'q=auto' (imageSlim) is disabled.",
        };
      }
      quality = "auto";
    } else if (
      !NON_NEGATIVE_INT_REGEX.test(rawQ) ||
      Number(rawQ) > MAX_IMAGE_QUALITY
    ) {
      return {
        ok: false,
        error: `Invalid 'q' parameter: must be an integer between 0 and ${MAX_IMAGE_QUALITY}${allowPaidFeatures ? " or 'auto'" : ""}.`,
      };
    } else {
      quality = rawQ;
    }
  }

  let format: string | null = defaultFormat;
  if (searchParams.has("f")) {
    const rawF = (searchParams.get("f") ?? "").toLowerCase();
    if (!allowedFormats.has(rawF)) {
      return {
        ok: false,
        error: `Invalid or disallowed 'f' parameter: '${rawF}'.`,
      };
    }
    format = rawF;
  }

  let dependOn: "width" | "height" | undefined;
  if (searchParams.has("dependOn")) {
    const rawDependOn = searchParams.get("dependOn") ?? "";
    if (rawDependOn !== "width" && rawDependOn !== "height") {
      return {
        ok: false,
        error: "Invalid 'dependOn' parameter: must be 'width' or 'height'.",
      };
    }
    dependOn = rawDependOn;
  }

  return {
    ok: true,
    params: { width, height, quality, format, dependOn },
  };
}

export function buildCOSQuery({
  format,
  width,
  height,
  dependOn,
  quality,
}: ImageParams): { queryString: string; queryRecord: Record<string, string> } {
  const queryParams: string[] = [];

  if (width && height) {
    queryParams.push(
      (dependOn || "height") === "height"
        ? `imageMogr2/thumbnail/${width}x${height}/ignore-error/1`
        : `imageMogr2/thumbnail/!${width}x${height}r/ignore-error/1`,
    );
  } else if (height) {
    queryParams.push(`imageMogr2/thumbnail/x${height}/ignore-error/1`);
  } else if (width) {
    queryParams.push(`imageMogr2/thumbnail/${width}x/ignore-error/1`);
  }

  if (quality) {
    queryParams.push(
      quality !== "auto"
        ? `imageMogr2/quality/${quality}/ignore-error/1/minisize/1`
        : "imageSlim",
    );
  }

  if (format) {
    queryParams.push(`imageMogr2/format/${format}/minisize/1/ignore-error/1`);
  }

  const queryString = queryParams.join("|");
  const queryRecord: Record<string, string> = queryString
    ? { [queryString]: "" }
    : {};

  return { queryString, queryRecord };
}

export type LocalFallbackConfig = {
  enabled: boolean;
  sizeThresholdBytes: number;
  maxInputBytes: number;
  defaultQuality: number;
  limiter: ConcurrencyLimiter;
};

export type DiskCacheRuntime = {
  instance: DiskImageCache;
  maxEntryBytes: number;
};

type FallbackJobResult = {
  buffer: Buffer;
  contentType: string;
  processor: "sharp-fallback" | "cos";
  inputBytes: number;
  inputWidth?: number;
  inputHeight?: number;
  bloatPrevented?: boolean;
  pixelsExceeded?: boolean;
};

const fallbackSingleflight = new Singleflight<FallbackJobResult>();

function isUpstreamTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "TimeoutError") return true;
  const cause = err.cause;
  if (cause instanceof Error) {
    if (
      cause.name === "ConnectTimeoutError" ||
      cause.name === "HeadersTimeoutError" ||
      cause.name === "BodyTimeoutError"
    ) {
      return true;
    }
    const code = (cause as { code?: string }).code;
    if (
      code === "UND_ERR_CONNECT_TIMEOUT" ||
      code === "UND_ERR_HEADERS_TIMEOUT" ||
      code === "UND_ERR_BODY_TIMEOUT"
    ) {
      return true;
    }
  }
  return false;
}

async function measureCOSCompressionRatio({
  originalUrl,
  bucketUrl,
  secretId,
  secretKey,
  objectKey,
  compressedBytes,
  requestId,
}: {
  originalUrl: string;
  bucketUrl: string;
  secretId: string;
  secretKey: string;
  objectKey: string;
  compressedBytes: number;
  requestId?: string;
}) {
  try {
    const authToken = COS.getAuthorization({
      SecretId: secretId,
      SecretKey: secretKey,
      Method: "HEAD" as COS.Method,
      Key: objectKey,
      Query: {},
      Headers: {
        host: bucketUrl,
      },
    });

    const headRes = await fetch(originalUrl, {
      method: "HEAD",
      headers: {
        Host: bucketUrl,
        authorization: authToken,
      },
      signal: AbortSignal.timeout(5_000),
    });
    await headRes.body?.cancel();

    if (!headRes.ok) return;
    const originalBytes = Number(headRes.headers.get("content-length"));
    if (!Number.isFinite(originalBytes) || originalBytes <= 0) return;

    cosBytesInTotal.inc(originalBytes);
    cosBytesOutTotal.inc(compressedBytes);
    cosCompressionSamplesTotal.inc();

    const savedRatio = Number(
      ((originalBytes - compressedBytes) / originalBytes).toFixed(4),
    );
    logger.info(
      {
        request_id: requestId,
        path: objectKey,
        original_bytes: originalBytes,
        compressed_bytes: compressedBytes,
        saved_ratio: savedRatio,
      },
      "cos_compression_measured",
    );
  } catch (err) {
    logger.debug(
      { err, request_id: requestId, path: objectKey },
      "Async HEAD probe for COS compression ratio failed",
    );
  }
}

export async function fetchCOSObject({
  url,
  originalUrl,
  method,
  objectKey,
  queryRecord,
  ext,
  params,
  fallback,
  cache,
  enableCosCompressionMetrics,
  version,
  c,
}: {
  url: string;
  originalUrl: string;
  method: COS.Method;
  objectKey: string;
  queryRecord: Record<string, string>;
  ext: string;
  params: ImageParams;
  fallback: LocalFallbackConfig;
  cache: DiskCacheRuntime | null;
  enableCosCompressionMetrics: boolean;
  version: string;
  c: Context<Env, "*", BlankInput>;
}) {
  const isCacheableRequest =
    cache !== null && method.toUpperCase() === "GET" && !c.req.header("range");
  const cacheKey = isCacheableRequest ? buildCacheKey(objectKey, params) : null;

  if (cache && cacheKey) {
    const cached = await cache.instance.get(cacheKey);
    if (cached) {
      cacheRequestsTotal.inc({ result: "hit" });
      const cachedHeaders = new Headers();
      cachedHeaders.set("Content-Type", cached.meta.contentType);
      cachedHeaders.set("Content-Length", String(cached.meta.size));
      cachedHeaders.set("ETag", cached.meta.etag);
      if (cached.meta.lastModified) {
        cachedHeaders.set("Last-Modified", cached.meta.lastModified);
      }
      if (cached.meta.cacheControl) {
        cachedHeaders.set("Cache-Control", cached.meta.cacheControl);
      }
      cachedHeaders.set("Content-Disposition", "inline");
      cachedHeaders.set("X-Content-Type-Options", "nosniff");
      if (cached.meta.csp) {
        cachedHeaders.set("Content-Security-Policy", cached.meta.csp);
      }
      cachedHeaders.set("X-Image-Processor", cached.meta.processor);
      cachedHeaders.set("X-Image-Cache", "HIT");

      if (c.req.header("if-none-match") === cached.meta.etag) {
        return new Response(null, { status: 304, headers: cachedHeaders });
      }

      return new Response(cache.instance.createWebStream(cached.filePath), {
        status: 200,
        headers: cachedHeaders,
      });
    }
    cacheRequestsTotal.inc({ result: "miss" });
  } else {
    cacheRequestsTotal.inc({ result: "bypass" });
  }

  const { COS_SECRET_ID, COS_SECRET_KEY, BUCKET_URL } = env<NodeJSEnv>(c);

  const authToken = COS.getAuthorization({
    SecretId: COS_SECRET_ID,
    SecretKey: COS_SECRET_KEY,
    Method: method,
    Key: objectKey,
    Query: queryRecord,
    Headers: {
      host: BUCKET_URL,
    },
  });

  const requestHeaders: Record<string, string> = {
    Host: BUCKET_URL,
    authorization: authToken,
  };

  for (const headerName of FORWARDED_REQUEST_HEADERS) {
    const value = c.req.header(headerName);
    if (value) {
      requestHeaders[headerName] = value;
    }
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: requestHeaders,
      signal: AbortSignal.any([
        c.req.raw.signal,
        AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      ]),
    });
  } catch (err) {
    if (c.req.raw.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    const isTimeout = isUpstreamTimeoutError(err);
    logger.warn(
      {
        err,
        request_id: c.get("requestId"),
        path: objectKey,
        timeout: isTimeout,
      },
      isTimeout
        ? "Upstream COS request timed out"
        : "Upstream COS fetch failed",
    );
    return c.json(
      {
        message: isTimeout ? "Upstream timeout." : "Upstream error.",
        requestId: c.get("requestId"),
        version,
      },
      isTimeout ? 504 : 502,
    );
  }

  if (response.status === 404) {
    await response.body?.cancel();
    return c.notFound();
  }

  if (response.status === 403) {
    await response.body?.cancel();
    logger.warn(
      {
        request_id: c.get("requestId"),
        path: objectKey,
        upstream_status: 403,
      },
      "Upstream COS returned 403 Forbidden",
    );
    return c.json(
      {
        message: "Forbidden.",
        requestId: c.get("requestId"),
        version,
      },
      403,
    );
  }

  if (response.status >= 400) {
    await response.body?.cancel();
    logger.warn(
      {
        request_id: c.get("requestId"),
        path: objectKey,
        upstream_status: response.status,
      },
      "Upstream COS returned error status",
    );
    return c.json(
      {
        message: "Upstream error.",
        requestId: c.get("requestId"),
        version,
      },
      502,
    );
  }

  if (fallback.enabled) {
    const fallbackDecision = shouldTriggerLocalFallback({
      method,
      status: response.status,
      ext,
      contentTypeHeader: response.headers.get("content-type"),
      contentLengthHeader: response.headers.get("content-length"),
      params,
      sizeThresholdBytes: fallback.sizeThresholdBytes,
    });

    if (fallbackDecision.shouldFallback) {
      const reason = fallbackDecision.reason;
      const upstreamLength = Number(response.headers.get("content-length"));
      if (
        Number.isFinite(upstreamLength) &&
        upstreamLength > fallback.maxInputBytes
      ) {
        await response.body?.cancel();
        fallbackJobsTotal.inc({ reason, outcome: "payload_too_large" });
        logger.warn(
          {
            request_id: c.get("requestId"),
            path: objectKey,
            fallback_reason: reason,
            upstream_bytes: upstreamLength,
          },
          "Rejected oversized upstream image for local fallback",
        );
        return c.json(
          {
            message: "Image is too large to process.",
            requestId: c.get("requestId"),
            version,
          },
          413,
        );
      }

      const fallbackStart = performance.now();
      const upstreamContentType =
        response.headers.get("content-type") ?? "application/octet-stream";
      const normalizedUpstreamMime = upstreamContentType
        .split(";")[0]
        .trim()
        .toLowerCase();

      const executeFallbackTask = async (
        limiterSignal?: AbortSignal,
      ): Promise<FallbackJobResult> => {
        return fallback.limiter.run(async () => {
          const inputBuffer = await readBodyWithLimit(
            response.body,
            fallback.maxInputBytes,
          );
          const inputBytes = inputBuffer.byteLength;

          try {
            const compressed = await compressImageLocally(inputBuffer, params, {
              defaultQuality: fallback.defaultQuality,
            });

            // Prevent bloat: if re-encoding made the image larger when the format
            // didn't change (or triggered by size-threshold), keep the smaller original.
            if (
              compressed.buffer.byteLength >= inputBytes &&
              (reason === "size-threshold" ||
                normalizedUpstreamMime === compressed.contentType)
            ) {
              return {
                buffer: inputBuffer,
                contentType: upstreamContentType,
                processor: "cos",
                inputBytes,
                inputWidth: compressed.inputWidth,
                inputHeight: compressed.inputHeight,
                bloatPrevented: true,
              };
            }

            return {
              buffer: compressed.buffer,
              contentType: compressed.contentType,
              processor: "sharp-fallback",
              inputBytes,
              inputWidth: compressed.inputWidth,
              inputHeight: compressed.inputHeight,
            };
          } catch (err) {
            if (err instanceof InputPixelsTooLargeError) {
              logger.warn(
                {
                  request_id: c.get("requestId"),
                  path: objectKey,
                  fallback_reason: reason,
                  input_bytes: inputBytes,
                  input_width: err.width,
                  input_height: err.height,
                },
                "Skipped local sharp fallback: image exceeds pixel limit",
              );
              return {
                buffer: inputBuffer,
                contentType: upstreamContentType,
                processor: "cos",
                inputBytes,
                inputWidth: err.width,
                inputHeight: err.height,
                pixelsExceeded: true,
              };
            }
            throw err;
          }
        }, limiterSignal);
      };

      let result: FallbackJobResult;
      let coalesced = false;
      try {
        if (cacheKey) {
          if (fallbackSingleflight.has(cacheKey)) {
            await response.body?.cancel();
          }
          const sf = await fallbackSingleflight.run(
            cacheKey,
            () => executeFallbackTask(),
            c.req.raw.signal,
          );
          result = sf.value;
          coalesced = sf.coalesced;
          if (coalesced) {
            await response.body?.cancel();
          }
        } else {
          result = await executeFallbackTask(c.req.raw.signal);
        }
      } catch (err) {
        await response.body?.cancel();
        if (err instanceof PayloadTooLargeError) {
          fallbackJobsTotal.inc({ reason, outcome: "payload_too_large" });
          logger.warn(
            {
              request_id: c.get("requestId"),
              path: objectKey,
              fallback_reason: reason,
            },
            "Upstream image stream exceeded fallback size limit",
          );
          return c.json(
            {
              message: "Image is too large to process.",
              requestId: c.get("requestId"),
              version,
            },
            413,
          );
        }
        if (err instanceof QueueFullError) {
          fallbackJobsTotal.inc({ reason, outcome: "queue_full" });
          logger.warn(
            {
              request_id: c.get("requestId"),
              path: objectKey,
              fallback_reason: reason,
            },
            "Local sharp fallback queue is full",
          );
          return c.json(
            {
              message: "Service busy, please retry later.",
              requestId: c.get("requestId"),
              version,
            },
            503,
          );
        }
        if (err instanceof RequestAbortedError) {
          fallbackJobsTotal.inc({ reason, outcome: "aborted" });
          return new Response(null, { status: 499 });
        }
        if (isUpstreamTimeoutError(err)) {
          fallbackJobsTotal.inc({ reason, outcome: "timeout" });
          logger.warn(
            {
              err,
              request_id: c.get("requestId"),
              path: objectKey,
              fallback_reason: reason,
            },
            "Upstream image stream timed out during local fallback",
          );
          return c.json(
            {
              message: "Upstream timeout.",
              requestId: c.get("requestId"),
              version,
            },
            504,
          );
        }
        fallbackJobsTotal.inc({ reason, outcome: "error" });
        throw err;
      }

      const fallbackDurationMs = Math.round(performance.now() - fallbackStart);
      const { buffer, contentType, processor, inputBytes } = result;

      if (!coalesced) {
        if (result.pixelsExceeded) {
          fallbackJobsTotal.inc({ reason, outcome: "pixels_too_large" });
        } else if (result.bloatPrevented) {
          fallbackJobsTotal.inc({ reason, outcome: "bloat_prevented" });
          logger.info(
            {
              request_id: c.get("requestId"),
              path: objectKey,
              fallback_reason: reason,
              input_bytes: inputBytes,
              output_bytes: buffer.byteLength,
              input_width: result.inputWidth,
              input_height: result.inputHeight,
              fallback_duration_ms: fallbackDurationMs,
              output_type: contentType,
            },
            "sharp_fallback_bloat_prevented",
          );
        } else {
          fallbackJobsTotal.inc({ reason, outcome: "success" });
          fallbackDurationSeconds.observe(fallbackDurationMs / 1000);
          fallbackBytesInTotal.inc(inputBytes);
          fallbackBytesOutTotal.inc(buffer.byteLength);

          logger.info(
            {
              request_id: c.get("requestId"),
              path: objectKey,
              fallback_reason: reason,
              input_bytes: inputBytes,
              output_bytes: buffer.byteLength,
              input_width: result.inputWidth,
              input_height: result.inputHeight,
              fallback_duration_ms: fallbackDurationMs,
              output_type: contentType,
            },
            "sharp_fallback_completed",
          );
        }
      }

      const fallbackHeaders = new Headers();
      for (const headerName of [
        "cache-control",
        "expires",
        "last-modified",
        "age",
        "date",
      ] as const) {
        const value = response.headers.get(headerName);
        if (value !== null) {
          fallbackHeaders.set(headerName, value);
        }
      }
      fallbackHeaders.set("Content-Type", contentType);
      fallbackHeaders.set("Content-Length", String(buffer.byteLength));
      fallbackHeaders.set("Content-Disposition", "inline");
      fallbackHeaders.set("X-Content-Type-Options", "nosniff");
      fallbackHeaders.set("X-Image-Processor", processor);
      fallbackHeaders.set(
        "X-Image-Cache",
        coalesced ? "COALESCED" : cacheKey ? "MISS" : "BYPASS",
      );

      if (!coalesced && cache && cacheKey) {
        void cache.instance.set(cacheKey, buffer, {
          contentType,
          lastModified: response.headers.get("last-modified") ?? undefined,
          cacheControl: response.headers.get("cache-control") ?? undefined,
          processor,
        });
      }

      return new Response(new Uint8Array(buffer), {
        status: 200,
        headers: fallbackHeaders,
      });
    }
  }

  const newHeaders = new Headers();
  for (const headerName of FORWARDED_RESPONSE_HEADERS) {
    const value = response.headers.get(headerName);
    if (value !== null) {
      newHeaders.set(headerName, value);
    }
  }

  newHeaders.set("Content-Disposition", "inline");
  newHeaders.set("X-Content-Type-Options", "nosniff");
  newHeaders.set("X-Image-Processor", "cos");
  newHeaders.set("X-Image-Cache", cacheKey ? "MISS" : "BYPASS");

  const contentType = (
    response.headers.get("content-type") ?? ""
  ).toLowerCase();
  let csp: string | undefined;
  if (
    ext === "svg" ||
    contentType.includes("svg") ||
    contentType.includes("html") ||
    contentType.includes("xml")
  ) {
    csp = "default-src 'none'; sandbox";
    newHeaders.set("Content-Security-Policy", csp);
  }

  const isBodyless = response.status === 304 || method.toUpperCase() === "HEAD";
  if (isBodyless) {
    await response.body?.cancel();
    return new Response(null, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    });
  }

  if (
    enableCosCompressionMetrics &&
    method.toUpperCase() === "GET" &&
    response.status === 200 &&
    ext !== "svg" &&
    Object.keys(queryRecord).length > 0
  ) {
    const compressedBytes = Number(response.headers.get("content-length"));
    if (Number.isFinite(compressedBytes) && compressedBytes > 0) {
      void measureCOSCompressionRatio({
        originalUrl,
        bucketUrl: BUCKET_URL,
        secretId: COS_SECRET_ID,
        secretKey: COS_SECRET_KEY,
        objectKey,
        compressedBytes,
        requestId: c.get("requestId"),
      });
    }
  }

  let clientBody: ReadableStream<Uint8Array> | null = response.body;
  if (cache && cacheKey && response.status === 200 && response.body) {
    const upstreamLen = Number(response.headers.get("content-length"));
    const fitsCache =
      !Number.isFinite(upstreamLen) || upstreamLen <= cache.maxEntryBytes;
    if (fitsCache) {
      const [toClient, toCache] = response.body.tee();
      clientBody = toClient;
      void readBodyWithLimit(toCache, cache.maxEntryBytes)
        .then((buf) =>
          cache.instance.set(cacheKey, buf, {
            contentType:
              response.headers.get("content-type") ??
              "application/octet-stream",
            etag: response.headers.get("etag") ?? undefined,
            lastModified: response.headers.get("last-modified") ?? undefined,
            cacheControl: response.headers.get("cache-control") ?? undefined,
            csp,
            processor: "cos",
          }),
        )
        .catch(() => {
          // Exceeded maxEntryBytes or stream interrupted; ignore cache write
        });
    }
  }

  return new Response(clientBody, {
    status: response.status,
    statusText: response.statusText,
    headers: newHeaders,
  });
}
