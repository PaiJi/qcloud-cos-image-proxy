import http from "node:http";
import {
  Counter,
  collectDefaultMetrics,
  Gauge,
  Histogram,
  Registry,
} from "prom-client";
import { logger } from "#utils/logger.ts";

export const metricsRegistry = new Registry();

// Collect Node.js RSS memory, heap, CPU, GC, and event loop lag metrics
collectDefaultMetrics({ register: metricsRegistry });

export const httpRequestsTotal = new Counter({
  name: "image_proxy_requests_total",
  help: "Total HTTP requests handled by qcloud-cos-image-proxy",
  labelNames: ["method", "status", "processor"] as const,
  registers: [metricsRegistry],
});

export const httpRequestDurationSeconds = new Histogram({
  name: "image_proxy_request_duration_seconds",
  help: "HTTP request duration in seconds",
  labelNames: ["processor", "status_class"] as const,
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15],
  registers: [metricsRegistry],
});

export const fallbackJobsTotal = new Counter({
  name: "image_proxy_fallback_total",
  help: "Total local sharp fallback jobs by trigger reason and outcome",
  labelNames: ["reason", "outcome"] as const,
  registers: [metricsRegistry],
});

export const fallbackDurationSeconds = new Histogram({
  name: "image_proxy_fallback_duration_seconds",
  help: "Local sharp fallback processing duration in seconds",
  buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [metricsRegistry],
});

export const fallbackBytesInTotal = new Counter({
  name: "image_proxy_fallback_bytes_in_total",
  help: "Total upstream bytes read into local sharp fallback",
  registers: [metricsRegistry],
});

export const fallbackBytesOutTotal = new Counter({
  name: "image_proxy_fallback_bytes_out_total",
  help: "Total compressed bytes output by local sharp fallback",
  registers: [metricsRegistry],
});

export const fallbackActiveGauge = new Gauge({
  name: "image_proxy_fallback_active",
  help: "Number of currently active local sharp fallback jobs",
  registers: [metricsRegistry],
});

export const fallbackQueuedGauge = new Gauge({
  name: "image_proxy_fallback_queued",
  help: "Number of requests currently queued for local sharp fallback",
  registers: [metricsRegistry],
});

export const cacheRequestsTotal = new Counter({
  name: "image_proxy_cache_requests_total",
  help: "Total disk cache lookups by result (hit, miss, bypass)",
  labelNames: ["result"] as const,
  registers: [metricsRegistry],
});

export const cacheBytesGauge = new Gauge({
  name: "image_proxy_cache_bytes",
  help: "Current disk space used by the local image cache in bytes",
  registers: [metricsRegistry],
});

export const cacheEntriesGauge = new Gauge({
  name: "image_proxy_cache_entries",
  help: "Current number of cached images on disk",
  registers: [metricsRegistry],
});

export const cacheEvictionsTotal = new Counter({
  name: "image_proxy_cache_evictions_total",
  help: "Total disk cache evictions by reason (lru, ttl)",
  labelNames: ["reason"] as const,
  registers: [metricsRegistry],
});

export const responseSizeBytes = new Histogram({
  name: "image_proxy_response_bytes",
  help: "Served image response size in bytes",
  labelNames: ["processor", "cache_status"] as const,
  buckets: [
    10_240, // 10 KB
    51_200, // 50 KB
    102_400, // 100 KB
    262_144, // 256 KB
    524_288, // 512 KB
    1_048_576, // 1 MB
    2_097_152, // 2 MB
    5_242_880, // 5 MB
    10_485_760, // 10 MB
  ],
  registers: [metricsRegistry],
});

export const responseBytesTotal = new Counter({
  name: "image_proxy_response_bytes_total",
  help: "Total bytes served for image responses",
  labelNames: ["processor", "cache_status"] as const,
  registers: [metricsRegistry],
});

export const oversizedResponsesTotal = new Counter({
  name: "image_proxy_oversized_responses_total",
  help: "Total image responses whose final size still exceeds FALLBACK_SIZE_THRESHOLD_MB",
  labelNames: ["processor", "cache_status"] as const,
  registers: [metricsRegistry],
});

export const cosBytesInTotal = new Counter({
  name: "image_proxy_cos_bytes_in_total",
  help: "Total original image bytes measured via async HEAD for COS-processed cache misses",
  registers: [metricsRegistry],
});

export const cosBytesOutTotal = new Counter({
  name: "image_proxy_cos_bytes_out_total",
  help: "Total compressed image bytes returned by COS for measured cache misses",
  registers: [metricsRegistry],
});

export const cosCompressionSamplesTotal = new Counter({
  name: "image_proxy_cos_compression_samples_total",
  help: "Total number of COS-processed images sampled for compression ratio",
  registers: [metricsRegistry],
});

export function startMetricsServer(port: number): http.Server {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      try {
        const body = await metricsRegistry.metrics();
        res.writeHead(200, { "Content-Type": metricsRegistry.contentType });
        res.end(body);
      } catch (err) {
        logger.error({ err }, "Failed to collect Prometheus metrics");
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("Internal server error");
      }
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  server.listen(port, () => {
    logger.info({ port }, "Prometheus metrics server listening");
  });

  return server;
}
