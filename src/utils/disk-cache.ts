import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ImageParams } from "#polyfills/cos.ts";
import { logger } from "#utils/logger.ts";

export type CachedImageMeta = {
  key: string;
  contentType: string;
  etag: string;
  lastModified?: string;
  cacheControl?: string;
  csp?: string;
  processor: "cos" | "sharp-fallback";
  size: number;
  createdAt: number;
  expiresAt: number;
  lastAccessedAt: number;
};

export type DiskCacheHooks = {
  onStatsChange?: (stats: { bytes: number; entries: number }) => void;
  onEvict?: (reason: "lru" | "ttl") => void;
};

export function buildCacheKey(objectKey: string, params: ImageParams): string {
  const raw = [
    objectKey,
    `w=${params.width ?? ""}`,
    `h=${params.height ?? ""}`,
    `d=${params.dependOn ?? ""}`,
    `q=${params.quality ?? ""}`,
    `f=${params.format ?? ""}`,
  ].join("|");
  return crypto.createHash("sha256").update(raw).digest("hex");
}

export class DiskImageCache {
  private readonly dir: string;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly maxEntryBytes: number;
  private readonly hooks?: DiskCacheHooks;

  // Map preserves insertion order: oldest = LRU, newest = MRU
  private readonly entries = new Map<string, CachedImageMeta>();
  private totalBytes = 0;

  constructor(options: {
    dir: string;
    maxBytes: number;
    ttlMs: number;
    maxEntryBytes: number;
    hooks?: DiskCacheHooks;
  }) {
    this.dir = options.dir;
    this.maxBytes = options.maxBytes;
    this.ttlMs = options.ttlMs;
    this.maxEntryBytes = options.maxEntryBytes;
    this.hooks = options.hooks;
  }

  private getPaths(key: string) {
    const shard = key.slice(0, 2);
    const shardDir = path.join(this.dir, shard);
    return {
      shardDir,
      binPath: path.join(shardDir, `${key}.bin`),
      metaPath: path.join(shardDir, `${key}.json`),
    };
  }

  private notifyStats() {
    this.hooks?.onStatsChange?.({
      bytes: this.totalBytes,
      entries: this.entries.size,
    });
  }

  async init(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true });
    const now = Date.now();
    const loaded: CachedImageMeta[] = [];

    const shardEntries = await fsp.readdir(this.dir, { withFileTypes: true });
    for (const shard of shardEntries) {
      if (!shard.isDirectory()) continue;
      const shardDir = path.join(this.dir, shard.name);
      const files = await fsp.readdir(shardDir);

      for (const file of files) {
        const fullPath = path.join(shardDir, file);
        if (file.includes(".tmp-")) {
          await fsp.rm(fullPath, { force: true }).catch(() => {});
          continue;
        }
        if (!file.endsWith(".json")) continue;

        try {
          const raw = await fsp.readFile(fullPath, "utf8");
          const meta = JSON.parse(raw) as CachedImageMeta;
          const binPath = `${fullPath.slice(0, -5)}.bin`;
          const stat = await fsp.stat(binPath);

          if (
            !meta.key ||
            !meta.contentType ||
            now > meta.expiresAt ||
            stat.size !== meta.size
          ) {
            await fsp.rm(fullPath, { force: true }).catch(() => {});
            await fsp.rm(binPath, { force: true }).catch(() => {});
            if (now > meta.expiresAt) {
              this.hooks?.onEvict?.("ttl");
            }
            continue;
          }

          loaded.push(meta);
        } catch {
          await fsp.rm(fullPath, { force: true }).catch(() => {});
        }
      }
    }

    // Sort oldest accessed first so Map insertion order reflects LRU
    loaded.sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    for (const meta of loaded) {
      this.entries.set(meta.key, meta);
      this.totalBytes += meta.size;
    }

    await this.evictIfNeeded();
    this.notifyStats();
    logger.info(
      {
        cache_dir: this.dir,
        entries: this.entries.size,
        total_bytes: this.totalBytes,
        max_bytes: this.maxBytes,
      },
      "Disk image cache initialized",
    );
  }

  async get(
    key: string,
  ): Promise<{ meta: CachedImageMeta; filePath: string } | null> {
    const meta = this.entries.get(key);
    if (!meta) return null;

    const now = Date.now();
    if (now > meta.expiresAt) {
      await this.delete(key, "ttl");
      return null;
    }

    const { binPath } = this.getPaths(key);
    try {
      await fsp.access(binPath);
    } catch {
      this.entries.delete(key);
      this.totalBytes = Math.max(0, this.totalBytes - meta.size);
      this.notifyStats();
      return null;
    }

    // Refresh LRU position
    meta.lastAccessedAt = now;
    this.entries.delete(key);
    this.entries.set(key, meta);

    return { meta, filePath: binPath };
  }

  createWebStream(filePath: string): ReadableStream<Uint8Array> {
    return Readable.toWeb(
      fs.createReadStream(filePath),
    ) as ReadableStream<Uint8Array>;
  }

  async set(
    key: string,
    data: Buffer,
    info: {
      contentType: string;
      etag?: string;
      lastModified?: string;
      cacheControl?: string;
      csp?: string;
      processor: "cos" | "sharp-fallback";
    },
  ): Promise<boolean> {
    if (data.byteLength === 0 || data.byteLength > this.maxEntryBytes) {
      return false;
    }

    const { shardDir, binPath, metaPath } = this.getPaths(key);
    await fsp.mkdir(shardDir, { recursive: true });

    const now = Date.now();
    const etag =
      info.etag ||
      `"${crypto.createHash("sha256").update(data).digest("hex").slice(0, 32)}"`;

    const meta: CachedImageMeta = {
      key,
      contentType: info.contentType,
      etag,
      lastModified: info.lastModified,
      cacheControl: info.cacheControl,
      csp: info.csp,
      processor: info.processor,
      size: data.byteLength,
      createdAt: now,
      expiresAt: now + this.ttlMs,
      lastAccessedAt: now,
    };

    const suffix = `.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
    const tmpBin = `${binPath}${suffix}`;
    const tmpMeta = `${metaPath}${suffix}`;

    try {
      await fsp.writeFile(tmpBin, data);
      await fsp.writeFile(tmpMeta, JSON.stringify(meta), "utf8");
      await fsp.rename(tmpBin, binPath);
      await fsp.rename(tmpMeta, metaPath);
    } catch (err) {
      await fsp.rm(tmpBin, { force: true }).catch(() => {});
      await fsp.rm(tmpMeta, { force: true }).catch(() => {});
      logger.warn({ err, key }, "Failed to write disk cache entry");
      return false;
    }

    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.size);
      this.entries.delete(key);
    }

    this.entries.set(key, meta);
    this.totalBytes += meta.size;

    await this.evictIfNeeded();
    this.notifyStats();
    return true;
  }

  private async delete(key: string, reason?: "lru" | "ttl"): Promise<void> {
    const meta = this.entries.get(key);
    if (!meta) return;

    this.entries.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - meta.size);

    const { binPath, metaPath } = this.getPaths(key);
    await fsp.rm(binPath, { force: true }).catch(() => {});
    await fsp.rm(metaPath, { force: true }).catch(() => {});

    if (reason) {
      this.hooks?.onEvict?.(reason);
    }
    this.notifyStats();
  }

  private async evictIfNeeded(): Promise<void> {
    const now = Date.now();
    // First purge any expired entries from the front
    for (const [key, meta] of this.entries) {
      if (now > meta.expiresAt) {
        await this.delete(key, "ttl");
      }
    }

    // Evict LRU entries until totalBytes <= maxBytes
    while (this.totalBytes > this.maxBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      await this.delete(oldestKey, "lru");
    }
  }

  getStats() {
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxBytes: this.maxBytes,
    };
  }
}
