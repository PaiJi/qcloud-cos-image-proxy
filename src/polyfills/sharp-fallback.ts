import sharp from "sharp";
import type { ImageParams } from "./cos.ts";
import { DEFAULT_FALLBACK_FORMAT } from "../const/image.ts";

// Keep memory usage predictable in containerized environments
sharp.cache(false);
sharp.concurrency(1);

const COMPRESSIBLE_BITMAP_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/avif",
  "image/gif",
  "image/tiff",
  "image/bmp",
  "image/x-ms-bmp",
  "image/heif",
  "image/heic",
]);

const FORMAT_TO_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  tif: "image/tiff",
  tiff: "image/tiff",
  bmp: "image/bmp",
  heif: "image/heif",
  heic: "image/heic",
};

export class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

export class QueueFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueFullError";
  }
}

export class RequestAbortedError extends Error {
  constructor(message = "Request aborted while waiting in queue.") {
    super(message);
    this.name = "RequestAbortedError";
  }
}

type QueueEntry = {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
};

export class ConcurrencyLimiter {
  private active = 0;
  private readonly queue: QueueEntry[] = [];
  private readonly maxConcurrency: number;
  private readonly maxQueueSize: number;
  private readonly onStateChange?: (active: number, queued: number) => void;

  constructor(
    maxConcurrency: number,
    maxQueueSize = maxConcurrency * 4,
    onStateChange?: (active: number, queued: number) => void
  ) {
    this.maxConcurrency = maxConcurrency;
    this.maxQueueSize = maxQueueSize;
    this.onStateChange = onStateChange;
  }

  private notify() {
    this.onStateChange?.(this.active, this.queue.length);
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      throw new RequestAbortedError();
    }

    if (this.active >= this.maxConcurrency) {
      if (this.queue.length >= this.maxQueueSize) {
        throw new QueueFullError(
          "Image fallback processor is busy, please try again later."
        );
      }

      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
            this.notify();
          }
          entry.cleanup();
          reject(new RequestAbortedError());
        };

        const entry: QueueEntry = {
          resolve,
          reject,
          cleanup: () => {
            signal?.removeEventListener("abort", onAbort);
          },
        };

        signal?.addEventListener("abort", onAbort, { once: true });
        this.queue.push(entry);
        this.notify();
      });
    }

    this.active++;
    this.notify();
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.queue.shift();
      this.notify();
      if (next) {
        next.cleanup();
        next.resolve();
      }
    }
  }
}

export type FallbackDecision =
  | { shouldFallback: false }
  | { shouldFallback: true; reason: "format-mismatch" | "size-threshold" };

export function shouldTriggerLocalFallback({
  method,
  status,
  ext,
  contentTypeHeader,
  contentLengthHeader,
  params,
  sizeThresholdBytes,
}: {
  method: string;
  status: number;
  ext: string;
  contentTypeHeader: string | null;
  contentLengthHeader: string | null;
  params: ImageParams;
  sizeThresholdBytes: number;
}): FallbackDecision {
  if (method.toUpperCase() !== "GET" || status !== 200) {
    return { shouldFallback: false };
  }

  if (ext === "svg") {
    return { shouldFallback: false };
  }

  const normalizedMime = (contentTypeHeader ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (!COMPRESSIBLE_BITMAP_MIMES.has(normalizedMime)) {
    return { shouldFallback: false };
  }

  // Trigger A: Requested a target format, but COS returned a different format
  if (params.format) {
    const expectedMime = FORMAT_TO_MIME[params.format];
    if (expectedMime && normalizedMime !== expectedMime) {
      return { shouldFallback: true, reason: "format-mismatch" };
    }
  }

  // Trigger B: COS response exceeds size threshold
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > sizeThresholdBytes) {
      return { shouldFallback: true, reason: "size-threshold" };
    }
  }

  return { shouldFallback: false };
}

export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<Buffer> {
  if (!body) {
    return Buffer.alloc(0);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new PayloadTooLargeError(
          `Upstream image exceeds maximum fallback input size (${maxBytes} bytes).`
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

export async function compressImageLocally(
  input: Buffer,
  params: ImageParams,
  options: {
    defaultQuality: number;
    fallbackFormat?: string;
  }
): Promise<{ buffer: Buffer; contentType: string }> {
  const targetFormat = (
    params.format ||
    options.fallbackFormat ||
    DEFAULT_FALLBACK_FORMAT
  ).toLowerCase();

  const rawQuality =
    params.quality && params.quality !== "auto"
      ? Number(params.quality)
      : options.defaultQuality;
  // sharp encoders require quality in 1..100
  const quality = Math.max(1, Math.min(100, rawQuality));

  const preserveAnimation = targetFormat === "gif" || targetFormat === "webp";

  let pipeline = sharp(input, {
    failOn: "error",
    animated: preserveAnimation,
  }).rotate();

  const width = params.width ? Number(params.width) : undefined;
  const height = params.height ? Number(params.height) : undefined;

  if (width && height) {
    pipeline = pipeline.resize({
      width,
      height,
      fit: params.dependOn === "width" ? "outside" : "inside",
      withoutEnlargement: true,
    });
  } else if (width) {
    pipeline = pipeline.resize({
      width,
      withoutEnlargement: true,
    });
  } else if (height) {
    pipeline = pipeline.resize({
      height,
      withoutEnlargement: true,
    });
  }

  let contentType: string;
  switch (targetFormat) {
    case "jpg":
    case "jpeg":
      // 4:4:4 chroma subsampling preserves crisp text edges without color bleed
      pipeline = pipeline.jpeg({
        quality,
        mozjpeg: true,
        chromaSubsampling: "4:4:4",
      });
      contentType = "image/jpeg";
      break;
    case "png":
      pipeline = pipeline.png({
        quality,
        compressionLevel: 8,
        palette: true,
      });
      contentType = "image/png";
      break;
    case "avif":
      pipeline = pipeline.avif({
        quality: Math.min(quality, 65),
        effort: 4,
      });
      contentType = "image/avif";
      break;
    case "gif":
      pipeline = pipeline.gif();
      contentType = "image/gif";
      break;
    case "tif":
    case "tiff":
      pipeline = pipeline.tiff({ quality });
      contentType = "image/tiff";
      break;
    case "webp":
    default:
      pipeline = pipeline.webp({ quality, effort: 4, smartSubsample: true });
      contentType = "image/webp";
      break;
  }

  const buffer = await pipeline.toBuffer();
  return { buffer, contentType };
}
