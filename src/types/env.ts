export type NodeJSEnv = {
  COS_SECRET_ID: string;
  COS_SECRET_KEY: string;
  BUCKET_URL: string;
  DEFAULT_FORMAT?: string;
  DEFAULT_QUALITY?: string;
  ALLOW_PAID_FEATURES?: string;
  ENABLE_LOCAL_FALLBACK?: string;
  FALLBACK_SIZE_THRESHOLD_MB?: string;
  FALLBACK_MAX_INPUT_MB?: string;
  FALLBACK_MAX_CONCURRENCY?: string;
  LOG_LEVEL?: string;
  METRICS_PORT?: string;
  PORT?: string;
  SENTRY_DSN?: string;
};
