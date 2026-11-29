import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import sharp from "sharp";
import {
  ConcurrencyLimiter,
  compressImageLocally,
  InputPixelsTooLargeError,
  PayloadTooLargeError,
  QueueFullError,
  RequestAbortedError,
  readBodyWithLimit,
  Singleflight,
  shouldTriggerLocalFallback,
} from "#polyfills/sharp-fallback.ts";

describe("shouldTriggerLocalFallback", () => {
  it("triggers on format mismatch", () => {
    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "png",
        contentTypeHeader: "image/png",
        contentLengthHeader: "500000",
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "jpg",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: true, reason: "format-mismatch" },
    );
  });

  it("triggers when response exceeds size threshold for lossless or non-target format", () => {
    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "png",
        contentTypeHeader: "image/png",
        contentLengthHeader: String(3 * 1024 * 1024),
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "png",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: true, reason: "size-threshold" },
    );

    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "jpg",
        contentTypeHeader: "image/jpeg",
        contentLengthHeader: String(3 * 1024 * 1024),
        params: {
          width: null,
          height: null,
          quality: "85",
          format: null,
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: true, reason: "size-threshold" },
    );
  });

  it("skips size-threshold when COS already returned the target lossy format", () => {
    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "png",
        contentTypeHeader: "image/webp",
        contentLengthHeader: String(3 * 1024 * 1024),
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "webp",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: false },
    );

    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "jpg",
        contentTypeHeader: "image/jpeg",
        contentLengthHeader: String(3 * 1024 * 1024),
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "jpg",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: false },
    );
  });

  it("skips normal COS responses, SVG, HEAD, and 304", () => {
    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "jpg",
        contentTypeHeader: "image/jpeg",
        contentLengthHeader: "150000",
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "jpg",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: false },
    );

    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "GET",
        status: 200,
        ext: "svg",
        contentTypeHeader: "image/svg+xml",
        contentLengthHeader: String(5 * 1024 * 1024),
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "jpg",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: false },
    );

    assert.deepEqual(
      shouldTriggerLocalFallback({
        method: "HEAD",
        status: 200,
        ext: "png",
        contentTypeHeader: "image/png",
        contentLengthHeader: String(5 * 1024 * 1024),
        params: {
          width: null,
          height: null,
          quality: "85",
          format: "jpg",
          dependOn: undefined,
        },
        sizeThresholdBytes: 2 * 1024 * 1024,
      }),
      { shouldFallback: false },
    );
  });
});

describe("compressImageLocally", () => {
  it("compresses and resizes PNG to 4:4:4 JPEG and WebP", async () => {
    const raw = crypto.randomBytes(600 * 400 * 3);
    const png = await sharp(raw, {
      raw: { width: 600, height: 400, channels: 3 },
    })
      .png()
      .toBuffer();

    const jpg = await compressImageLocally(
      png,
      {
        width: "300",
        height: null,
        quality: null,
        format: "jpg",
        dependOn: undefined,
      },
      { defaultQuality: 85 },
    );
    assert.equal(jpg.contentType, "image/jpeg");
    assert.ok(jpg.buffer.byteLength < png.byteLength / 5);
    const jpgMeta = await sharp(jpg.buffer).metadata();
    assert.equal(jpgMeta.width, 300);
    assert.equal(jpgMeta.height, 200);
    assert.equal(jpgMeta.chromaSubsampling, "4:4:4");

    const webp = await compressImageLocally(
      png,
      {
        width: null,
        height: null,
        quality: "85",
        format: "webp",
        dependOn: undefined,
      },
      { defaultQuality: 85 },
    );
    assert.equal(webp.contentType, "image/webp");
    assert.ok(webp.buffer.byteLength < png.byteLength);
    assert.equal(webp.inputWidth, 600);
    assert.equal(webp.inputHeight, 400);
  });

  it("throws InputPixelsTooLargeError when input exceeds pixel limit", async () => {
    const raw = crypto.randomBytes(100 * 100 * 3);
    const png = await sharp(raw, {
      raw: { width: 100, height: 100, channels: 3 },
    })
      .png()
      .toBuffer();

    await assert.rejects(
      () =>
        compressImageLocally(
          png,
          {
            width: null,
            height: null,
            quality: "85",
            format: "webp",
            dependOn: undefined,
          },
          { defaultQuality: 85, maxInputPixels: 5000 },
        ),
      InputPixelsTooLargeError,
    );
  });
});

describe("Singleflight", () => {
  it("coalesces concurrent calls and supports per-caller abort", async () => {
    const sf = new Singleflight<string>();
    let runs = 0;
    let resolveTask: (v: string) => void = () => {};

    const p1 = sf.run("key-a", () => {
      runs++;
      return new Promise<string>((resolve) => {
        resolveTask = resolve;
      });
    });

    const ac = new AbortController();
    const p2 = sf.run("key-a", async () => "should-not-run", ac.signal);
    const p3 = sf.run("key-a", async () => "should-not-run");

    assert.equal(sf.has("key-a"), true);
    ac.abort();
    await assert.rejects(() => p2, RequestAbortedError);

    resolveTask("shared-result");
    assert.deepEqual(await p1, { value: "shared-result", coalesced: false });
    assert.deepEqual(await p3, { value: "shared-result", coalesced: true });
    assert.equal(runs, 1);
    assert.equal(sf.size, 0);
  });
});

describe("readBodyWithLimit", () => {
  it("throws PayloadTooLargeError when stream exceeds limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(1024));
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    await assert.rejects(
      () => readBodyWithLimit(stream, 1500),
      PayloadTooLargeError,
    );
  });
});

describe("ConcurrencyLimiter", () => {
  it("enforces max concurrency, queue limit, and abort cancellation", async () => {
    const limiter = new ConcurrencyLimiter(1, 1);
    let releaseFirst: (v: string) => void = () => {};
    const p1 = limiter.run(
      () =>
        new Promise<string>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    const p2 = limiter.run(async () => "second");
    await assert.rejects(
      () => limiter.run(async () => "third"),
      QueueFullError,
    );

    const limiter2 = new ConcurrencyLimiter(1, 2);
    let releaseSecond: (v: string) => void = () => {};
    const q1 = limiter2.run(
      () =>
        new Promise<string>((resolve) => {
          releaseSecond = resolve;
        }),
    );
    const ac = new AbortController();
    const q2 = limiter2.run(async () => "never", ac.signal);
    ac.abort();
    await assert.rejects(() => q2, RequestAbortedError);

    releaseFirst("first");
    releaseSecond("done");
    assert.equal(await p1, "first");
    assert.equal(await p2, "second");
    assert.equal(await q1, "done");
  });
});
