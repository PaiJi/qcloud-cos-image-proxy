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
  FREE_OUTPUT_FORMAT_SET,
} from "./const/image.ts";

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

  const rawPort = process.env.PORT?.trim();
  const port = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT '${rawPort}': must be an integer 1..65535.`);
  }

  return {
    bucketUrl,
    allowPaidFeatures,
    defaultFormat,
    port,
  };
}

const config = validateStartupConfig();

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
