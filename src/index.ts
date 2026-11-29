import "./instrument.ts";
import * as Sentry from "@sentry/node";

import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import { HTTPException } from "hono/http-exception";
import {
  buildCOSQuery,
  fetchCOSObject,
  parseImageParams,
  validatePathname,
} from "./polyfills/cos.ts";
import {
  ALL_OUTPUT_FORMAT_SET,
  DEFAULT_FALLBACK_MAX_CONCURRENCY,
  DEFAULT_FALLBACK_MAX_INPUT_MB,
  DEFAULT_FALLBACK_QUALITY,
  DEFAULT_FALLBACK_SIZE_THRESHOLD_MB,
  FREE_OUTPUT_FORMAT_SET,
  MAX_IMAGE_QUALITY,
} from "./const/image.ts";
import { ConcurrencyLimiter } from "./polyfills/sharp-fallback.ts";

import type COS from "cos-nodejs-sdk-v5";

import packageJson from "../package.json" with { type: "json" };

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
      `Missing required environment variables: ${missing.join(", ")}`
    );
  }

  const bucketUrl = process.env.BUCKET_URL!.trim();
  if (
    bucketUrl.includes("://") ||
    bucketUrl.includes("/") ||
    /\s/.test(bucketUrl)
  ) {
    throw new Error(
      `Invalid BUCKET_URL '${bucketUrl}': expected hostname only (e.g. 'bucket-123456.cos.ap-shanghai.myqcloud.com').`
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
        `Invalid or disallowed DEFAULT_FORMAT '${defaultFormat}' (ALLOW_PAID_FEATURES=${allowPaidFeatures}).`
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
        `Invalid DEFAULT_QUALITY '${rawDefaultQuality}': must be an integer 0..${MAX_IMAGE_QUALITY}.`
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
  if (!Number.isFinite(fallbackSizeThresholdMb) || fallbackSizeThresholdMb <= 0) {
    throw new Error(
      `Invalid FALLBACK_SIZE_THRESHOLD_MB '${rawSizeThresholdMb}': must be a positive number.`
    );
  }

  const rawMaxInputMb = process.env.FALLBACK_MAX_INPUT_MB?.trim();
  const fallbackMaxInputMb = rawMaxInputMb
    ? Number(rawMaxInputMb)
    : DEFAULT_FALLBACK_MAX_INPUT_MB;
  if (!Number.isFinite(fallbackMaxInputMb) || fallbackMaxInputMb <= 0) {
    throw new Error(
      `Invalid FALLBACK_MAX_INPUT_MB '${rawMaxInputMb}': must be a positive number.`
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
      `Invalid FALLBACK_MAX_CONCURRENCY '${rawMaxConcurrency}': must be an integer 1..64.`
    );
  }

  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT '${rawPort}': must be an integer 1..65535.`);
  }

  return {
    bucketUrl,
    allowPaidFeatures,
    defaultFormat,
    defaultQuality,
    enableLocalFallback,
    fallbackSizeThresholdBytes: Math.round(
      fallbackSizeThresholdMb * 1024 * 1024
    ),
    fallbackMaxInputBytes: Math.round(fallbackMaxInputMb * 1024 * 1024),
    fallbackQuality: defaultQuality
      ? Math.max(1, Number(defaultQuality))
      : DEFAULT_FALLBACK_QUALITY,
    fallbackMaxConcurrency,
    port,
  };
}

const config = validateStartupConfig();
const fallbackLimiter = new ConcurrencyLimiter(config.fallbackMaxConcurrency);

const app = new Hono();

app.use(
  "*",
  cors({
    origin: "*",
  })
);

app.use("*", requestId());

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
      400
    );
  }

  const { queryString, queryRecord } = buildCOSQuery(parsedParams.params);
  const upstreamUrl = queryString
    ? `https://${config.bucketUrl}${originPathname}?${queryString}`
    : `https://${config.bucketUrl}${originPathname}`;

  return fetchCOSObject({
    url: upstreamUrl,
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
    404
  );
});

app.onError((err, c) => {
  // Report _all_ unhandled errors.
  Sentry.captureException(err);
  if (err instanceof HTTPException) {
    return err.getResponse();
  }
  return c.json({ error: "Internal server error" }, 500);
});

console.log(`Qcloud COS image proxy is running on port ${config.port}`);

const server = serve({
  fetch: app.fetch,
  port: config.port,
});

function shutdown(signal: string) {
  console.log(`Received ${signal}, shutting down gracefully...`);
  server.close(() => {
    process.exit(0);
  });
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
