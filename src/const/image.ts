export const FREE_IMAGE_FORMATS = [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
] as const;

export const PAID_IMAGE_FORMATS = [
  "avif",
  "heif",
  "heic",
  "tif",
  "tiff",
  "bmp",
] as const;

export const ALL_OUTPUT_IMAGE_FORMATS = [
  ...FREE_IMAGE_FORMATS,
  ...PAID_IMAGE_FORMATS,
] as const;

export const ALLOWED_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  ...ALL_OUTPUT_IMAGE_FORMATS,
  "svg",
]);

export const FREE_OUTPUT_FORMAT_SET: ReadonlySet<string> = new Set(
  FREE_IMAGE_FORMATS,
);

export const ALL_OUTPUT_FORMAT_SET: ReadonlySet<string> = new Set(
  ALL_OUTPUT_IMAGE_FORMATS,
);

export const MAX_IMAGE_DIMENSION = 10000;
export const MAX_IMAGE_QUALITY = 100;
export const UPSTREAM_TIMEOUT_MS = 15_000;

export const DEFAULT_FALLBACK_QUALITY = 85;
export const DEFAULT_FALLBACK_FORMAT = "webp";
export const DEFAULT_FALLBACK_SIZE_THRESHOLD_MB = 2;
export const DEFAULT_FALLBACK_MAX_INPUT_MB = 50;
export const DEFAULT_FALLBACK_MAX_INPUT_PIXELS = 64_000_000;
export const DEFAULT_FALLBACK_MAX_CONCURRENCY = 2;

export const DEFAULT_CACHE_DIR = "/tmp/cos-image-cache";
export const DEFAULT_CACHE_MAX_SIZE_MB = 2048;
export const DEFAULT_CACHE_TTL_HOURS = 168;
export const DEFAULT_CACHE_MAX_ENTRY_MB = 10;
