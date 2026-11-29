import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { buildCacheKey, DiskImageCache } from "#utils/disk-cache.ts";

async function makeTempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), "cos-cache-test-"));
}

describe("buildCacheKey", () => {
  it("produces distinct keys for different paths or params", () => {
    const k1 = buildCacheKey("/a.png", {
      width: "300",
      height: null,
      dependOn: undefined,
      quality: "85",
      format: "webp",
    });
    const k2 = buildCacheKey("/a.png", {
      width: "600",
      height: null,
      dependOn: undefined,
      quality: "85",
      format: "webp",
    });
    const k3 = buildCacheKey("/b.png", {
      width: "300",
      height: null,
      dependOn: undefined,
      quality: "85",
      format: "webp",
    });
    assert.notEqual(k1, k2);
    assert.notEqual(k1, k3);
  });
});

describe("DiskImageCache", () => {
  it("stores, retrieves, streams, and reloads persisted entries across restarts", async () => {
    const dir = await makeTempDir();
    try {
      const cache = new DiskImageCache({
        dir,
        maxBytes: 1024 * 1024,
        ttlMs: 60_000,
        maxEntryBytes: 100 * 1024,
      });
      await cache.init();

      const key = buildCacheKey("/hero.png", {
        width: null,
        height: null,
        dependOn: undefined,
        quality: "85",
        format: "webp",
      });
      const payload = Buffer.from("fake-webp-bytes");
      const saved = await cache.set(key, payload, {
        contentType: "image/webp",
        processor: "sharp-fallback",
      });
      assert.equal(saved, true);

      const hit = await cache.get(key);
      assert.ok(hit);
      assert.equal(hit.meta.contentType, "image/webp");
      assert.equal(hit.meta.processor, "sharp-fallback");

      const streamed = Buffer.from(
        await new Response(cache.createWebStream(hit.filePath)).arrayBuffer(),
      );
      assert.deepEqual(streamed, payload);

      // Simulate restart with a brand new DiskImageCache instance
      const cache2 = new DiskImageCache({
        dir,
        maxBytes: 1024 * 1024,
        ttlMs: 60_000,
        maxEntryBytes: 100 * 1024,
      });
      await cache2.init();
      const hitAfterRestart = await cache2.get(key);
      assert.ok(hitAfterRestart);
      assert.equal(hitAfterRestart.meta.size, payload.byteLength);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("evicts least-recently-used entries when maxBytes is exceeded", async () => {
    const dir = await makeTempDir();
    const evictions: string[] = [];
    try {
      const cache = new DiskImageCache({
        dir,
        maxBytes: 25,
        ttlMs: 60_000,
        maxEntryBytes: 20,
        hooks: {
          onEvict(reason) {
            evictions.push(reason);
          },
        },
      });
      await cache.init();

      const k1 = buildCacheKey("/1.png", {
        width: null,
        height: null,
        dependOn: undefined,
        quality: null,
        format: "webp",
      });
      const k2 = buildCacheKey("/2.png", {
        width: null,
        height: null,
        dependOn: undefined,
        quality: null,
        format: "webp",
      });
      const k3 = buildCacheKey("/3.png", {
        width: null,
        height: null,
        dependOn: undefined,
        quality: null,
        format: "webp",
      });

      await cache.set(k1, Buffer.alloc(10, 1), {
        contentType: "image/webp",
        processor: "cos",
      });
      await cache.set(k2, Buffer.alloc(10, 2), {
        contentType: "image/webp",
        processor: "cos",
      });

      // Touch k1 so k2 becomes the least-recently-used entry
      assert.ok(await cache.get(k1));

      // Adding k3 (10B) pushes total to 30B > 25B -> must evict k2
      await cache.set(k3, Buffer.alloc(10, 3), {
        contentType: "image/webp",
        processor: "cos",
      });

      assert.ok(await cache.get(k1));
      assert.equal(await cache.get(k2), null);
      assert.ok(await cache.get(k3));
      assert.deepEqual(evictions, ["lru"]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });

  it("expires entries after TTL and skips oversized entries", async () => {
    const dir = await makeTempDir();
    const evictions: string[] = [];
    try {
      const cache = new DiskImageCache({
        dir,
        maxBytes: 1024,
        ttlMs: 30,
        maxEntryBytes: 16,
        hooks: {
          onEvict(reason) {
            evictions.push(reason);
          },
        },
      });
      await cache.init();

      const kBig = buildCacheKey("/big.png", {
        width: null,
        height: null,
        dependOn: undefined,
        quality: null,
        format: "webp",
      });
      assert.equal(
        await cache.set(kBig, Buffer.alloc(32), {
          contentType: "image/webp",
          processor: "cos",
        }),
        false,
      );

      const kSmall = buildCacheKey("/small.png", {
        width: null,
        height: null,
        dependOn: undefined,
        quality: null,
        format: "webp",
      });
      assert.equal(
        await cache.set(kSmall, Buffer.alloc(8), {
          contentType: "image/webp",
          processor: "cos",
        }),
        true,
      );

      await new Promise((r) => setTimeout(r, 50));
      assert.equal(await cache.get(kSmall), null);
      assert.deepEqual(evictions, ["ttl"]);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
